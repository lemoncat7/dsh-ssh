import CodeBlock from '@tiptap/extension-code-block'
import { createMermaidPreview, isMermaidLanguage } from './mermaid-preview.js'
import { t } from './i18n.js'

/** Keep the original fenced code in the document; the diagram is only a node view. */
export const PreviewCodeBlock = CodeBlock.extend({
  addNodeView() {
    return ({ node, editor, getPos }) => {
      const dom = document.createElement('div'), toolbar = document.createElement('div'), canvas = document.createElement('div')
      const pre = document.createElement('pre'), code = document.createElement('code'), button = document.createElement('button')
      const source = document.createElement('textarea'); source.className = 'dsh-ssh-mermaid-source-editor'; source.contentEditable = 'false'
      source.setAttribute('aria-label', t('mermaid-preview.source')); source.spellcheck = false
      toolbar.className = 'dsh-ssh-mermaid-toolbar'; toolbar.contentEditable = 'false'
      const label = document.createElement('span'); label.textContent = 'Mermaid'
      button.type = 'button'; toolbar.append(label, button)
      canvas.className = 'dsh-ssh-mermaid-canvas'; canvas.contentEditable = 'false'
      pre.append(code); dom.append(toolbar, canvas, source, pre)
      let showing = false, diagram = false
      const show = (): void => { pre.hidden = diagram; source.hidden = !diagram || !showing; button.textContent = showing ? t('mermaid-preview.hideSource') : t('mermaid-preview.showSource'); button.setAttribute('aria-expanded', String(showing)) }
      let preview: ReturnType<typeof createMermaidPreview> | undefined
      button.onclick = event => { event.preventDefault(); showing = !showing; show() }
      source.oninput = () => {
        const position = getPos()
        if (!editor.isEditable || typeof position !== 'number') return
        editor.view.dispatch(editor.state.tr.insertText(source.value, position + 1, position + 1 + node.content.size))
      }
      source.onkeydown = event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') editor.view.someProp('handleKeyDown', handler => handler(editor.view, event))
      }
      const update = (next: typeof node): boolean => {
        if (next.type !== node.type) return false
        node = next; diagram = isMermaidLanguage(node.attrs.language)
        dom.className = diagram ? 'dsh-ssh-mermaid-block' : 'dsh-ssh-code-block'
        toolbar.hidden = !diagram; canvas.hidden = !diagram
        code.className = node.attrs.language ? `language-${node.attrs.language}` : ''
        if (source.value !== node.textContent) source.value = node.textContent
        source.readOnly = !editor.isEditable
        show()
        if (diagram) {
          preview ??= createMermaidPreview(canvas, () => { showing = true; show() })
          preview.update(node.textContent)
        } else { preview?.destroy(); preview = undefined }
        return true
      }
      update(node)
      return { dom, contentDOM: code, update, destroy: () => preview?.destroy(),
        stopEvent: event => event.target instanceof Node && (toolbar.contains(event.target) || canvas.contains(event.target) || source.contains(event.target)),
        ignoreMutation: mutation => mutation.type !== 'selection' && !code.contains(mutation.target),
      }
    }
  },
})
