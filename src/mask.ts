export const MASK = "***"

export function masked(
  text: string,
  secrets: readonly string[],
): { readonly shown: string; readonly pending: string } {
  const values = [...new Set(secrets)]
    .filter((value) => value !== "")
    .sort((a, b) => b.length - a.length)
  const replaced = values.reduce((each, value) => each.split(value).join(MASK), text)
  const from = Math.max(0, replaced.length - (values[0]?.length ?? 1) + 1)
  for (let cut = from; cut < replaced.length; cut += 1) {
    const end = replaced.slice(cut)
    if (values.some((value) => value.length > end.length && value.startsWith(end))) {
      return { shown: replaced.slice(0, cut), pending: end }
    }
  }
  return { shown: replaced, pending: "" }
}
