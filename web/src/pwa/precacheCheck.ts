/**
 * Build-time assertion that the precache manifest holds what offline start
 * needs. Workbox silently skips a file above `maximumFileSizeToCacheInBytes`;
 * the WASM kernel is the one that matters.
 */
export const REQUIRED_PRECACHE: readonly { label: string; pattern: RegExp }[] = [
  { label: 'index.html', pattern: /(^|\/)index\.html$/ },
  { label: 'the WASM kernel', pattern: /\.wasm$/ },
  { label: 'the startup scene', pattern: /(^|\/)scenes\/startup\.vscape$/ },
  { label: 'a JavaScript bundle', pattern: /\.js$/ },
];

/** The labels of required entries that are missing from the precache URLs. */
export function missingPrecacheEntries(urls: readonly string[]): string[] {
  return REQUIRED_PRECACHE.filter(({ pattern }) => !urls.some((url) => pattern.test(url))).map(
    ({ label }) => label,
  );
}

/** Every `url:"..."` of a minified precache manifest in a built `sw.js`. */
export function precacheUrlsOfWorker(source: string): string[] {
  const urls: string[] = [];
  for (const match of source.matchAll(/["']?\burl["']?\s*:\s*(["'`])([^"'`]+)\1/g)) {
    if (match[2]) urls.push(match[2]);
  }
  return urls;
}
