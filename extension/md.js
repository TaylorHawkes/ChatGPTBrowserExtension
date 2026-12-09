// Small Markdown renderer for model output, shared by the Google panel, the
// sidebar and the writing helper. Everything is HTML-escaped first, so only the
// tags generated here can reach the page.
(() => {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const inline = s => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener nofollow">$1</a>');

  function markdown(src) {
    const out = [];
    const lines = src.split('\n');
    let list = null;
    let para = [];
    const flushPara = () => { if (para.length) out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; };
    const flushList = () => { if (list) out.push(`</${list}>`); list = null; };
    const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fence = line.match(/^\s*```\s*([\w+#.-]*)/);
      if (fence) {
        flushPara(); flushList();
        const lang = fence[1].toLowerCase();
        const code = [];
        while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
        const cls = lang && globalThis.Prism?.languages[lang] ? ` class="language-${lang}"` : '';
        out.push(`<pre><code${cls}>${esc(code.join('\n'))}</code></pre>`);
        continue;
      }
      // GitHub-style table: header row, then a |---|---| separator row.
      if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
        flushPara(); flushList();
        const head = cells(line);
        const rows = [];
        i++;
        while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) rows.push(cells(lines[++i]));
        out.push('<div class="md-table"><table><thead><tr>' + head.map(c => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>' +
          rows.map(r => '<tr>' + r.map(c => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') + '</tbody></table></div>');
        continue;
      }
      const h = line.match(/^(#{1,6})\s+(.*)/);
      const ul = line.match(/^\s*[-*+]\s+(.*)/);
      const ol = line.match(/^\s*\d+[.)]\s+(.*)/);
      if (h) { flushPara(); flushList(); out.push(`<h4>${inline(h[2])}</h4>`); }
      else if (ul || ol) {
        flushPara();
        const kind = ul ? 'ul' : 'ol';
        if (list !== kind) { flushList(); out.push(`<${kind}>`); list = kind; }
        out.push(`<li>${inline((ul || ol)[1])}</li>`);
      } else if (!line.trim()) { flushPara(); flushList(); }
      else { flushList(); para.push(line); }
    }
    flushPara(); flushList();
    return out.join('');
  }

  // Render into an element and add copy buttons to code blocks.
  function renderInto(el, text, final) {
    el.innerHTML = markdown(text);
    el.querySelectorAll('pre').forEach(pre => {
      const copy = document.createElement('button');
      copy.className = 'cbe-copy';
      copy.textContent = 'Copy';
      copy.onclick = () => navigator.clipboard.writeText(pre.querySelector('code').textContent).then(() => {
        copy.textContent = 'Copied';
        setTimeout(() => (copy.textContent = 'Copy'), 1200);
      });
      pre.prepend(copy);
    });
    if (final && globalThis.Prism) el.querySelectorAll('pre code[class*="language-"]').forEach(c => Prism.highlightElement(c));
  }

  globalThis.cbeMarkdown = { markdown, renderInto, escape: esc };
})();
