/** unicode-script@1.2.0 provides an ES module without a declaration file. */
declare module "unicode-script" {
  export function unicodeScriptCode(char: string | number): string | undefined;
  export function listUnicodeScriptCodes(): Set<string>;
}
