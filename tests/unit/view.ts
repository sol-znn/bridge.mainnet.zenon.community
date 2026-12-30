import { createRenderer, nextTick, ssrContextKey, type Component } from 'vue'

/**
 * Runs a view's own `<script setup>` with its watchers, and draws nothing: the
 * page as drawn is qualified in the browser suite. What it declares is readable
 * and writable on `state`, as in its template.
 */
export async function openView(component: Component) {
  const { createApp } = createRenderer<object, object>({ patchProp() {}, insert() {}, remove() {}, createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    setText() {}, setElementText() {}, parentNode: () => null, nextSibling: () => null })
  const app = createApp({ ...component, render: () => null } as Component)
  // Outside a browser a view is compiled for a server, whose context lists the modules it used.
  app.provide(ssrContextKey, { modules: new Set() })
  const view = app.mount({}) as unknown as { $: { setupState: Record<string, any> } }
  await nextTick()
  return { state: view.$.setupState, settle: async () => { await nextTick(); await new Promise((resolve) => setTimeout(resolve)); await nextTick() }, close: () => app.unmount() }
}
