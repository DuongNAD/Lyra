/** Do `vite.optionalAssets.ts` khai báo lúc dựng; không khai báo (test) thì coi như có đủ. */
declare const __LIVA_OPTIONAL_ASSETS__: readonly string[] | undefined;

export function hasOptionalAsset(url: string): boolean {
  return typeof __LIVA_OPTIONAL_ASSETS__ === 'undefined' || __LIVA_OPTIONAL_ASSETS__.includes(url);
}
