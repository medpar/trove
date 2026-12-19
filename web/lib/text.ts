// Plain-text helpers shared by the save pipeline and the data layer. Kept apart from extract.ts
// so reading the library never loads the HTML parsers.

/** Markdown to one line of plain text. */
export const plain = (md: string) => md.replace(/!\[[^\]]*]\([^)]*\)/g, '').replace(/\[([^\]]*)]\([^)]*\)/g, '$1').replace(/[#>*_`~|-]+/g, ' ').replace(/\s+/g, ' ').trim();

export const wordCount = (s: string) => (s.match(/[\p{L}\p{N}]+/gu) || []).length;
