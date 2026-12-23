mod flow_control;

use flow_control::OutputWindow;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::Serialize;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc as std_mpsc;
use std::sync::{Arc, Mutex};
use tauri::Emitter;

#[derive(Clone, Serialize)]
struct TerminalOutput {
    sequence: u64,
    bytes: usize,
    data: String,
}

/// Find the last valid UTF-8 boundary in a byte slice.
/// Returns (valid_bytes, leftover_bytes) where leftover_bytes is the count
/// of trailing bytes that form an incomplete UTF-8 sequence.
fn find_utf8_boundary(bytes: &[u8]) -> (usize, usize) {
    if bytes.is_empty() {
        return (0, 0);
    }
    // Fast path: check only the last few bytes for incomplete multi-byte sequences.
    // A UTF-8 continuation byte starts with 0b10xxxxxx. Walk backwards from the end
    // to find the start of the last (possibly incomplete) character.
    let len = bytes.len();
    let check_start = len.saturating_sub(3); // at most 3 trailing continuation bytes
    let mut i = len;
    // Find the leading byte of the last character by scanning backwards
    while i > check_start {
        i -= 1;
        let b = bytes[i];
        if b & 0x80 == 0 {
            // ASCII byte — everything is complete
            return (len, 0);
        }
        if b & 0xC0 != 0x80 {
            // Found a leading byte (0b11xxxxxx). Determine expected char length.
            let char_len = if b & 0xE0 == 0xC0 {
                2
            } else if b & 0xF0 == 0xE0 {
                3
            } else if b & 0xF8 == 0xF0 {
                4
            } else {
                // Invalid leading byte — treat as complete (lossy)
                return (len, 0);
            };
            let available = len - i;
            if available >= char_len {
                // The multi-byte character is complete
                return (len, 0);
            }
            // Incomplete character: split before this leading byte
            return (i, available);
        }
        // continuation byte — keep walking backwards
    }
    // All checked bytes are continuation bytes without a leading byte — treat as complete (lossy)
    (len, 0)
}

pub struct TerminalSession {
    write_tx: std_mpsc::Sender<String>,
    master: Arc<Mutex<Box<dyn portable_pty::MasterPty + Send>>>,
    child: Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>>,
    alive: Arc<AtomicBool>,
    pub id: String,
    pub shell_name: String,
    /// Directory the shell was started in (`None` = process default). The
    /// working directory is fixed at spawn; nothing is typed into the shell
    /// afterwards, so a shell that is still running its profile cannot lose it.
    pub initial_dir: Option<String>,
    output_window: Arc<OutputWindow>,
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Relaxed);
        self.output_window.close();
        if let Ok(mut child) = self.child.lock() {
            if let Err(error) = child.kill() {
                eprintln!("Failed to terminate terminal {}: {error}", self.id);
            }
            // portable-pty 0.8.1 discards Windows TerminateProcess failures,
            // so observe the process rather than trusting kill() or entering
            // its unbounded WaitForSingleObject(INFINITE).
            #[cfg(windows)]
            {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
                loop {
                    match child.try_wait() {
                        Ok(Some(_)) => break,
                        Err(error) => {
                            eprintln!(
                                "Failed to observe terminal {} exit: {error}; closing ConPTY",
                                self.id
                            );
                            break;
                        }
                        Ok(None) => {}
                    }
                    let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                    if remaining.is_zero() {
                        eprintln!("Terminal {} exit was not observed before the shutdown deadline; closing ConPTY", self.id);
                        break;
                    }
                    std::thread::sleep(remaining.min(std::time::Duration::from_millis(10)));
                }
            }
            // Windows needs no Unix-style zombie reaping. Closing the master
            // next shuts down ConPTY and signals any clients still attached.
            #[cfg(not(windows))]
            let _ = child.wait();
        }
    }
}

impl TerminalSession {
    pub fn spawn(
        app: tauri::AppHandle,
        initial_dir: Option<&str>,
        rows: u16,
        cols: u16,
    ) -> Result<Self, String> {
        let session_id = uuid::Uuid::new_v4().to_string();
        // --- Shell detection ---
        let shell = Self::detect_shell()?;
        let shell_name = std::path::Path::new(&shell)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("sh")
            .to_string();
        #[cfg(windows)]
        let shell_name = shell_name.to_ascii_lowercase();

        let pty_system = native_pty_system();

        let size = PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        };

        let pair = pty_system
            .openpty(size)
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        let mut cmd = CommandBuilder::new(&shell);

        // --- Shell launch flags ---
        match shell_name.as_str() {
            "fish" => {
                cmd.args(["--login", "--interactive"]);
            }
            "bash" => {
                // -i only; --rcfile is added below and requires non-login mode
                cmd.arg("-i");
            }
            "pwsh" | "pwsh.exe" | "powershell" | "powershell.exe" => {
                // PowerShell: -NoLogo -NoExit, prompt override via -Command
                cmd.args(["-NoLogo", "-NoExit"]);
            }
            "cmd" | "cmd.exe" => {
                // cmd.exe: /K keeps the shell open, chcp 65001 sets UTF-8 code page.
                // cmd cannot use a UNC working directory; pushd maps the share to
                // a drive before the prompt appears instead of starting in a
                // fallback directory and typing a cd later.
                match initial_dir.filter(|dir| dir.starts_with("\\\\") || dir.starts_with("//")) {
                    Some(share) => {
                        let quoted =
                            crate::coding_cli::quote_path(std::path::Path::new(share), "cmd.exe")
                                .map_err(|e| e.to_string())?;
                        cmd.args(["/K", &format!("pushd {quoted} && chcp 65001 >nul")]);
                    }
                    None => {
                        cmd.args(["/K", "chcp 65001 >nul"]);
                        if let Some(dir) = initial_dir {
                            cmd.cwd(dir);
                        }
                    }
                }
            }
            _ => {
                // zsh, sh, etc: login + interactive
                cmd.args(["-l", "-i"]);
            }
        }

        if !matches!(shell_name.as_str(), "cmd" | "cmd.exe") {
            if let Some(dir) = initial_dir {
                cmd.cwd(dir);
            }
        }

        // Inherit environment from parent process
        for (key, val) in std::env::vars() {
            cmd.env(key, val);
        }
        // A GUI process keeps its startup PATH. The same installer locations
        // used by environment detection must also reach CLI child processes.
        #[cfg(windows)]
        cmd.env("PATH", crate::commands::setup_commands::user_shell_path());
        // Inject proxy environment variables (overrides inherited values)
        for (key, val) in crate::proxy::env_pairs() {
            cmd.env(key, val);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("AI_WORKBENCH_TERMINAL", "1");
        cmd.env("FORCE_COLOR", "1");

        Self::setup_terminal_capabilities(&mut cmd);

        // --- Cross-shell prompt inhibitors ---
        // These disable third-party prompt tools across all shells.
        cmd.env("DISABLE_AUTO_UPDATE", "true"); // oh-my-zsh update check
        cmd.env("DISABLE_UPDATE_PROMPT", "true"); // oh-my-zsh update prompt
        cmd.env("ZSH_DISABLE_COMPFIX", "true"); // zsh compaudit check
        cmd.env("STARSHIP_SHELL", ""); // disable starship detection
        cmd.env("STARSHIP_SESSION_KEY", ""); // disable starship session
        cmd.env("VIRTUAL_ENV_DISABLE_PROMPT", "1"); // disable virtualenv prompt
        cmd.env("CONDA_CHANGEPS1", "false"); // disable conda prompt
        cmd.env("POSH_THEME", ""); // disable oh-my-posh theme
        cmd.env("POWERLINE_COMMAND", ""); // disable powerline

        let user_home = Self::user_home_dir();

        // --- Per-shell prompt override ---
        match shell_name.as_str() {
            "zsh" => Self::setup_zsh_prompt(&mut cmd, &user_home, &session_id),
            "bash" => Self::setup_bash_prompt(&mut cmd, &user_home, &session_id),
            "fish" => Self::setup_fish_prompt(&mut cmd, &user_home, &session_id),
            "pwsh" | "pwsh.exe" | "powershell" | "powershell.exe" => {
                Self::setup_powershell_prompt(&mut cmd);
            }
            "cmd" | "cmd.exe" => {
                // cmd.exe: set PROMPT env var for clean prompt
                cmd.env("PROMPT", "$P$G");
            }
            _ => {
                // sh or unknown: basic PS1
                cmd.env("PS1", "\\W $ ");
            }
        }

        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone reader: {}", e))?;

        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to take writer: {}", e))?;

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn shell: {}", e))?;

        let alive = Arc::new(AtomicBool::new(true));
        let alive_clone = alive.clone();
        let exit_session_id = session_id.clone();
        let output_event = format!("terminal-output-{}", session_id);
        let exit_event = format!("terminal-exit-{}", session_id);

        let output_window = Arc::new(OutputWindow::default());
        let flow = Arc::clone(&output_window);

        // A full output window stops the coalescer, then the reader and PTY.
        // Unclaimed warmup sessions use the same bounded queue until subscribed.
        let (tx, rx) = std::sync::mpsc::sync_channel::<Option<String>>(8);

        // Reader thread — reads from PTY, processes UTF-8, sends to coalescer
        std::thread::spawn(move || {
            let mut reader = reader;
            let mut buf = [0u8; 16384];
            let mut remainder_buf = [0u8; 4];
            let mut remainder_len: usize = 0;
            let mut initial_phase = true;
            let mut chunks_seen = 0u32;
            let mut combined = [0u8; 4 + 16384];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => {
                        let _ = tx.send(None);
                        break;
                    }
                    Ok(n) => {
                        let bytes = if remainder_len == 0 {
                            &buf[..n]
                        } else {
                            combined[..remainder_len]
                                .copy_from_slice(&remainder_buf[..remainder_len]);
                            combined[remainder_len..remainder_len + n].copy_from_slice(&buf[..n]);
                            &combined[..remainder_len + n]
                        };

                        let (valid_len, leftover) = find_utf8_boundary(bytes);
                        let data = String::from_utf8_lossy(&bytes[..valid_len]).into_owned();

                        if leftover > 0 {
                            let start = bytes.len() - leftover;
                            remainder_buf[..leftover].copy_from_slice(&bytes[start..]);
                            remainder_len = leftover;
                        } else {
                            remainder_len = 0;
                        }

                        if data.is_empty() {
                            continue;
                        }

                        // Initial phase: filter "Last login:" lines only.
                        // Do NOT drop chunks that are only whitespace/ANSI-escapes —
                        // those carry clear-screen, cursor-move, color-reset sequences
                        // that TUI apps rely on for correct layout.
                        if initial_phase {
                            chunks_seen += 1;
                            if chunks_seen > 5 {
                                initial_phase = false;
                            }
                            if data.contains("Last login:") {
                                let filtered: String = data
                                    .split('\n')
                                    .filter(|line| {
                                        let trimmed = line.trim_start_matches(|c: char| {
                                            c == '\r' || c == ' ' || c == '\t'
                                        });
                                        !trimmed.starts_with("Last login:")
                                    })
                                    .collect::<Vec<_>>()
                                    .join("\n");
                                if !filtered.is_empty() && tx.send(Some(filtered)).is_err() {
                                    break;
                                }
                            } else if tx.send(Some(data)).is_err() {
                                break;
                            }
                        } else if tx.send(Some(data)).is_err() {
                            break;
                        }
                    }
                    Err(_) => {
                        let _ = tx.send(None);
                        break;
                    }
                }
            }
            // ClosePseudoConsole may write a final frame and wait for it to be
            // consumed on Windows before 11 24H2. portable-pty retains another
            // read handle until after HPCON is dropped, so closing this reader
            // alone does not close the pipe. Once delivery stops, keep draining
            // without frontend credits until ConPTY closes the output pipe.
            #[cfg(windows)]
            let _ = std::io::copy(&mut reader, &mut std::io::sink());
        });

        // Coalesce for at most 5ms, then reserve credits until xterm parses them.
        std::thread::spawn(move || {
            use std::sync::mpsc::RecvTimeoutError;
            use std::time::{Duration, Instant};
            let coalesce = Duration::from_millis(5);
            const MAX_BATCH_BYTES: usize = 64 * 1024;

            let emit_output = |data: String| {
                let bytes = data.len();
                let Some(sequence) = flow.reserve(bytes) else {
                    return false;
                };
                if app
                    .emit(
                        &output_event,
                        TerminalOutput {
                            sequence,
                            bytes,
                            data,
                        },
                    )
                    .is_err()
                {
                    flow.close();
                    return false;
                }
                true
            };

            let handle_exit = || {
                alive_clone.store(false, Ordering::Relaxed);
                if flow.wait_until_drained() {
                    let _ = app.emit(&exit_event, &exit_session_id);
                }
            };

            loop {
                match rx.recv() {
                    Ok(Some(data)) => {
                        let mut batch = data;
                        let deadline = Instant::now() + coalesce;
                        loop {
                            let remaining = deadline.saturating_duration_since(Instant::now());
                            if remaining.is_zero() {
                                break;
                            }
                            match rx.recv_timeout(remaining) {
                                Ok(Some(more)) => {
                                    batch.push_str(&more);
                                    // 背压：批次过大立即冲刷，不再等满 5ms 窗口
                                    if batch.len() >= MAX_BATCH_BYTES {
                                        break;
                                    }
                                }
                                Ok(None) => {
                                    if !batch.is_empty() && !emit_output(batch) {
                                        return;
                                    }
                                    handle_exit();
                                    return;
                                }
                                Err(RecvTimeoutError::Timeout) => break,
                                Err(RecvTimeoutError::Disconnected) => {
                                    if !batch.is_empty() {
                                        emit_output(batch);
                                    }
                                    return;
                                }
                            }
                        }
                        if !batch.is_empty() && !emit_output(batch) {
                            return;
                        }
                    }
                    Ok(None) => {
                        handle_exit();
                        return;
                    }
                    Err(_) => return,
                }
            }
        });

        // Writer channel + dedicated writer thread — zero-contention path for input.
        // Large pastes are chunked to prevent PTY buffer overflow.
        //   macOS/Linux: 64KB chunks, flush-only — write_all blocks naturally when
        //                the 64KB kernel pipe buffer is full, so no delay needed.
        //   Windows:     4KB chunks + 1ms delay — ConPTY silently drops data if fed
        //                faster than its internal processing can drain.
        // Normal keystrokes (< chunk_size) skip chunking entirely.
        let (write_tx, write_rx) = std_mpsc::channel::<String>();
        let writer_alive = Arc::clone(&alive);
        std::thread::spawn(move || {
            let mut writer = writer;
            let chunk_size: usize = if cfg!(target_os = "windows") {
                4096
            } else {
                65536
            };
            for data in write_rx {
                if !writer_alive.load(Ordering::Acquire) {
                    break;
                }
                let bytes = data.as_bytes();
                if bytes.len() > chunk_size {
                    for chunk in bytes.chunks(chunk_size) {
                        if !writer_alive.load(Ordering::Acquire)
                            || writer
                                .write_all(chunk)
                                .and_then(|()| writer.flush())
                                .is_err()
                        {
                            return;
                        }
                        if cfg!(target_os = "windows") {
                            std::thread::sleep(std::time::Duration::from_millis(1));
                        }
                    }
                } else {
                    if writer
                        .write_all(bytes)
                        .and_then(|()| writer.flush())
                        .is_err()
                    {
                        return;
                    }
                }
            }
        });

        Ok(Self {
            write_tx,
            master: Arc::new(Mutex::new(pair.master)),
            child: Arc::new(Mutex::new(child)),
            alive,
            id: session_id,
            shell_name: shell_name.clone(),
            initial_dir: initial_dir.map(str::to_owned),
            output_window,
        })
    }

    pub fn subscribe_output(&self) {
        self.output_window.subscribe();
    }

    pub fn acknowledge_output(&self, sequence: u64) -> Result<(), String> {
        self.output_window.acknowledge(sequence)
    }

    /// 获取 shell 子进程 PID
    pub fn child_pid(&self) -> Option<u32> {
        self.child.lock().ok()?.process_id()
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }

    pub fn write(&self, data: &str) -> Result<(), String> {
        self.write_tx
            .send(data.to_string())
            .map_err(|_| "Write channel closed".to_string())
    }

    pub fn resize(&self, rows: u16, cols: u16) -> Result<(), String> {
        let master = self
            .master
            .lock()
            .map_err(|_| "Master lock poisoned".to_string())?;
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Resize error: {}", e))?;
        Ok(())
    }

    // ── Shell detection ─────────────────────────────────────────────

    fn detect_shell() -> Result<std::path::PathBuf, String> {
        #[cfg(windows)]
        {
            Self::detect_windows_shell(crate::commands::setup_commands::user_shell_path())
        }
        #[cfg(not(windows))]
        {
            // Unix: prefer $SHELL, fallback to common shells.
            Ok(std::env::var_os("SHELL")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| {
                    ["/bin/zsh", "/bin/bash", "/bin/sh"]
                        .into_iter()
                        .map(std::path::PathBuf::from)
                        .find(|path| path.exists())
                        .unwrap_or_else(|| "/bin/sh".into())
                }))
        }
    }

    #[cfg(windows)]
    fn detect_windows_shell(path: &str) -> Result<std::path::PathBuf, String> {
        // Resolve files only: starting PowerShell to probe it also runs profiles
        // and can wait indefinitely for interactive input.
        ["pwsh.exe", "powershell.exe", "cmd.exe"]
            .into_iter()
            .find_map(|program| crate::coding_cli::resolve_program(program, path).ok())
            .ok_or_else(|| "No PowerShell or cmd executable found in PATH".to_string())
    }

    fn setup_terminal_capabilities(cmd: &mut CommandBuilder) {
        if cfg!(windows) {
            // ConPTY intercepts capability queries without forwarding responses.
            // Remove inherited values too; an unknown terminal identity can make
            // CLI clients probe indefinitely.
            cmd.env_remove("TERM_PROGRAM");
            cmd.env_remove("TERM_FEATURES");
        } else {
            cmd.env("TERM_PROGRAM", "ShiGuang");
            cmd.env("TERM_FEATURES", "truecolor:clipboard:title:hyperlinks");
        }
    }

    fn user_home_dir() -> String {
        if cfg!(target_os = "windows") {
            std::env::var("USERPROFILE").unwrap_or_default()
        } else {
            std::env::var("HOME").unwrap_or_default()
        }
    }

    // ── Prompt overrides per shell ──────────────────────────────────

    /// zsh: ZDOTDIR approach with precmd hook for self-healing prompt.
    ///
    /// Redirecting ZDOTDIR moves *every* startup file, so the login files the
    /// user relies on for PATH (`~/.zprofile`, typically `brew shellenv`) must
    /// be forwarded explicitly or `omp`, `brew`, … are "command not found" in
    /// app terminals only. `~/.zlogin` is read after `.zshrc`; our `.zshrc`
    /// unsets ZDOTDIR at its end so zsh resolves `~/.zlogin` itself and child
    /// processes never inherit a path to the already-removed temp directory.
    fn setup_zsh_prompt(cmd: &mut CommandBuilder, user_home: &str, session_id: &str) {
        let dir = std::env::temp_dir().join(format!("shiguang_zsh_{}", session_id));
        if std::fs::create_dir_all(&dir).is_ok() {
            for name in [".zshenv", ".zprofile"] {
                let user_file = format!("{user_home}/{name}");
                let _ = std::fs::write(
                    dir.join(name),
                    format!("[ -f \"{user_file}\" ] && source \"{user_file}\"\n"),
                );
            }

            let zshrc_content = format!(
                r#"# Source user's original .zshrc
[ -f "{home}/.zshrc" ] && source "{home}/.zshrc"

# Persistent prompt override using precmd hook.
# Survives `source ~/.zshrc` because the function stays in memory
# and self-heals its position in precmd_functions.
unset STARSHIP_SHELL STARSHIP_SESSION_KEY 2>/dev/null
export VIRTUAL_ENV_DISABLE_PROMPT=1
export CONDA_CHANGEPS1=false
typeset -g POWERLEVEL9K_DISABLE_CONFIGURATION_WIZARD=true 2>/dev/null
# 彻底禁用 zsh 的部分行标记（避免新终端/分屏时出现 % 和空行）
unsetopt PROMPT_CR PROMPT_SP

__shiguang_prompt() {{
  PROMPT='%F{{110}}%1~%f $ '
  RPROMPT=''
  # Self-heal: always move to end of precmd_functions so we run last
  precmd_functions=(${{(@)precmd_functions:#__shiguang_prompt}} __shiguang_prompt)
}}

autoload -Uz add-zsh-hook
add-zsh-hook precmd __shiguang_prompt

PROMPT='%F{{110}}%1~%f $ '
RPROMPT=''
clear
# Self-cleanup; zsh then reads ~/.zlogin from $HOME and children see no ZDOTDIR.
rm -rf "{zdotdir}" 2>/dev/null
unset ZDOTDIR
"#,
                home = user_home,
                zdotdir = dir.display(),
            );
            let _ = std::fs::write(dir.join(".zshrc"), zshrc_content);
            cmd.env("ZDOTDIR", dir.to_string_lossy().as_ref());
        }
    }

    /// bash: --rcfile with PROMPT_COMMAND self-healing.
    fn setup_bash_prompt(cmd: &mut CommandBuilder, user_home: &str, session_id: &str) {
        let init_file = std::env::temp_dir().join(format!(".shiguang_bash_{}", session_id));
        let bash_content = format!(
            r#"# Source user's bash configs
[ -f "{home}/.bash_profile" ] && source "{home}/.bash_profile"
[ -f "{home}/.bashrc" ] && source "{home}/.bashrc"

# Persistent prompt override.
# __shiguang_prompt resets PS1 and re-injects itself into PROMPT_COMMAND
# so the clean prompt survives `source ~/.bashrc`.
unset STARSHIP_SHELL STARSHIP_SESSION_KEY 2>/dev/null
export VIRTUAL_ENV_DISABLE_PROMPT=1
export CONDA_CHANGEPS1=false

__shiguang_prompt() {{
    PS1='\[\033[38;5;110m\]\W\[\033[0m\] $ '
    # Self-heal: if PROMPT_COMMAND was overwritten, re-inject
    case "$PROMPT_COMMAND" in
        *__shiguang_prompt*) ;;
        *) PROMPT_COMMAND="__shiguang_prompt${{PROMPT_COMMAND:+;$PROMPT_COMMAND}}" ;;
    esac
}}
PROMPT_COMMAND='__shiguang_prompt'
clear
rm -f "{init}" 2>/dev/null
"#,
            home = user_home,
            init = init_file.display(),
        );
        let _ = std::fs::write(&init_file, &bash_content);
        cmd.args(["--rcfile", init_file.to_string_lossy().as_ref()]);
    }

    /// fish: 写入临时文件并用 --init-command source 后自删，避免残留到用户 config 目录
    fn setup_fish_prompt(cmd: &mut CommandBuilder, _user_home: &str, session_id: &str) {
        let snippet_path = std::env::temp_dir().join(format!("shiguang_fish_{}.fish", session_id));
        let fish_content = r#"# ShiGuang AI terminal prompt override (auto-cleaned)
if set -q AI_WORKBENCH_TERMINAL
    function fish_prompt
        set_color brblue
        echo -n (basename $PWD)
        set_color normal
        echo -n ' $ '
    end
    function fish_right_prompt; end
    function fish_greeting; end
end
"#;
        let _ = std::fs::write(&snippet_path, fish_content);
        // 用 --init-command source 临时文件并自删
        let init = format!(
            "source '{}'; rm -f '{}'",
            snippet_path.display(),
            snippet_path.display(),
        );
        cmd.args(["--init-command", &init]);
    }

    /// PowerShell loads the appropriate PS5/PS7 and redirected-home profiles
    /// normally before -Command; never guess their paths or source them twice.
    fn setup_powershell_prompt(cmd: &mut CommandBuilder) {
        let ps_init = concat!(
            "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); ",
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ",
            "$global:OutputEncoding = [Console]::OutputEncoding; ",
            "function global:prompt { ",
            "$dir = Split-Path -Leaf (Get-Location); ",
            "Write-Host -NoNewline -ForegroundColor Cyan $dir; ",
            "return ' $ ' ",
            "}; ",
            "Clear-Host"
        );
        cmd.args(["-Command", ps_init]);
    }

    // ── Cleanup ─────────────────────────────────────────────────────

    /// Remove leftover temp files from previous sessions.
    /// Called once at app startup instead of per-spawn to avoid scanning temp dir repeatedly.
    pub fn cleanup_stale_temp_files() {
        let tmp = std::env::temp_dir();
        if let Ok(entries) = std::fs::read_dir(&tmp) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if name_str.starts_with("shiguang_zsh_")
                    || name_str.starts_with(".shiguang_bash_")
                    || name_str.starts_with("shiguang_fish_")
                {
                    let _ = std::fs::remove_dir_all(entry.path());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inherited_capability_hints_follow_the_platform_contract() {
        let mut cmd = CommandBuilder::new("shell");
        cmd.env("TERM_PROGRAM", "parent-terminal");
        cmd.env("TERM_FEATURES", "parent-features");
        TerminalSession::setup_terminal_capabilities(&mut cmd);
        if cfg!(windows) {
            assert_eq!(cmd.get_env("TERM_PROGRAM"), None);
            assert_eq!(cmd.get_env("TERM_FEATURES"), None);
        } else {
            assert_eq!(
                cmd.get_env("TERM_PROGRAM"),
                Some(std::ffi::OsStr::new("ShiGuang"))
            );
            assert_eq!(
                cmd.get_env("TERM_FEATURES"),
                Some(std::ffi::OsStr::new("truecolor:clipboard:title:hyperlinks"))
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn zsh_terminals_read_every_login_file_and_do_not_leak_zdotdir() {
        if !std::path::Path::new("/bin/zsh").exists() {
            return;
        }
        let home = std::env::temp_dir().join(format!("shiguang-zsh-home-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&home).unwrap();
        for name in [".zshenv", ".zshrc", ".zlogin"] {
            std::fs::write(
                home.join(name),
                format!("export SHIGUANG_ORDER=\"$SHIGUANG_ORDER{name} \"\n"),
            )
            .unwrap();
        }
        // What `brew shellenv` does for most users: PATH only exists in .zprofile.
        std::fs::write(
            home.join(".zprofile"),
            "export SHIGUANG_ORDER=\"$SHIGUANG_ORDER.zprofile \"\nexport PATH=\"/shiguang-profile-bin:$PATH\"\n",
        )
        .unwrap();

        let session_id = uuid::Uuid::new_v4().to_string();
        let mut builder = CommandBuilder::new("/bin/zsh");
        TerminalSession::setup_zsh_prompt(&mut builder, home.to_str().unwrap(), &session_id);
        let zdotdir = builder.get_env("ZDOTDIR").unwrap().to_owned();

        let output = std::process::Command::new("/bin/zsh")
            .args([
                "-l",
                "-i",
                "-c",
                "print -r -- \"ORDER=$SHIGUANG_ORDER\"; print -r -- \"PATH=$PATH\"; \
                 print -r -- \"ZDOTDIR=${ZDOTDIR-unset}\"; \
                 print -r -- \"CHILD=$(/usr/bin/env | grep -c '^ZDOTDIR=')\"",
            ])
            .env_clear()
            .env("HOME", &home)
            .env("PATH", "/usr/bin:/bin")
            .env("TERM", "dumb")
            .env("ZDOTDIR", &zdotdir)
            .output()
            .unwrap();
        std::fs::remove_dir_all(&home).unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success(),
            "{stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(stdout.contains("ORDER=.zshenv .zprofile .zshrc .zlogin "), "{stdout}");
        assert!(stdout.contains("PATH=/shiguang-profile-bin:"), "{stdout}");
        assert!(stdout.contains("ZDOTDIR=unset"), "{stdout}");
        assert!(stdout.contains("CHILD=0"), "{stdout}");
        assert!(
            !std::path::Path::new(&zdotdir).exists(),
            "temp ZDOTDIR was not removed"
        );
    }

    #[cfg(windows)]
    #[test]
    fn shell_detection_resolves_files_without_executing_them() {
        let directory =
            std::env::temp_dir().join(format!("shiguang-shell-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        // Deliberately not runnable executables: detection must only resolve
        // their paths and must not run profiles or wait for a help subprocess.
        let legacy = directory.join("powershell.exe");
        let modern = directory.join("pwsh.exe");
        std::fs::write(&legacy, "not an executable").unwrap();
        let fallback = TerminalSession::detect_windows_shell(directory.to_str().unwrap());
        std::fs::write(&modern, "not an executable").unwrap();
        let preferred = TerminalSession::detect_windows_shell(directory.to_str().unwrap());
        std::fs::remove_file(&legacy).unwrap();
        std::fs::remove_file(&modern).unwrap();
        let missing = TerminalSession::detect_windows_shell(directory.to_str().unwrap());
        std::fs::remove_dir(directory).unwrap();
        assert_eq!(fallback.unwrap(), legacy);
        assert_eq!(preferred.unwrap(), modern);
        assert!(missing.is_err());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn powershell_initialization_sets_utf8_for_console_and_native_pipelines() {
        let path = crate::commands::setup_commands::user_shell_path();
        let legacy = crate::coding_cli::resolve_program("powershell.exe", path).unwrap();
        let modern = crate::coding_cli::resolve_program("pwsh.exe", path).ok();
        for shell in std::iter::once(legacy).chain(modern) {
            let mut builder = CommandBuilder::new(&shell);
            TerminalSession::setup_powershell_prompt(&mut builder);
            let init = builder.get_argv().last().unwrap().to_str().unwrap();
            let mut command = tokio::process::Command::new(shell);
            command
                .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
                .arg(format!(
                    "{init}; \
                 if ([Console]::InputEncoding.CodePage -ne 65001 -or \
                     [Console]::OutputEncoding.CodePage -ne 65001 -or \
                     $OutputEncoding.CodePage -ne 65001 -or \
                     $OutputEncoding.GetPreamble().Length -ne 0) {{ exit 7 }}; \
                 [Console]::WriteLine('中文 O''Brien [work]'); exit 0"
                ));
            let output = crate::commands::command_output_with_timeout(
                &mut command,
                std::time::Duration::from_secs(20),
                None,
            )
            .await
            .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(String::from_utf8(output.stdout)
                .unwrap()
                .lines()
                .any(|line| line == "中文 O'Brien [work]"));
        }
    }
}
