const pending = new WeakMap<HTMLElement, Promise<void>>()

export function mountMarkdownMath(element: HTMLElement, source: string, displayMode: boolean) {
  let current = true
  element.textContent = source
  const render = Promise.all([import('katex'), import('katex/dist/katex.min.css')])
    .then(([{ default: katex }]) => {
      if (current) katex.render(source, element, { displayMode, trust: false, throwOnError: false })
    })
    .catch(() => {
      if (current) element.textContent = source
    })
  pending.set(element, render)
  return () => {
    current = false
    pending.delete(element)
  }
}

/** Export also needs the final dimensions of newly mounted, offscreen rows. */
export async function waitForMarkdownMath(root: HTMLElement) {
  const formulas = root.querySelectorAll<HTMLElement>('[data-markdown-math]')
  await Promise.all(Array.from(formulas, formula => pending.get(formula)))
}
