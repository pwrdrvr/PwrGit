/** The first letter or number in the current workspace name. */
export function profileMonogram(name: string): string {
  return name.normalize("NFC").match(/[\p{L}\p{N}]\p{M}*/u)?.[0].toUpperCase() ?? "?";
}
