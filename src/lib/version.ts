/** True when `version` contains a stable x.y.z release that is >= `minimum`. */
export function versionAtLeast(version: string | null, minimum: readonly number[]): boolean {
  const match = version?.match(/\bv?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?/);
  if (!match || match[4]) return false;
  for (let index = 0; index < minimum.length; index++) {
    const part = Number(match[index + 1]);
    if (part !== minimum[index]) return part > minimum[index];
  }
  return true;
}
