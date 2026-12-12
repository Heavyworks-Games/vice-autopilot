'use strict';
// A small Markdown renderer for what agents write: headings, paragraphs, lists, tables, code,
// quotes, bold/italic/code/links inline. It builds DOM nodes with textContent only (never
// innerHTML), so nothing an agent writes can run or style the page. Links are shown, not followed.

(function () {
  const el = (tag, cls, kids) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    for (const k of kids || []) e.append(k);
    return e;
  };

  // inline: `code`, **bold**, *italic* / _italic_, [text](url), ~~strike~~
  const INLINE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|~~([^~\n]+?)~~|\[([^\]\n]+)\]\(([^)\s]+)\)|(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])|(?<![\w_])_(?!\s)([^_\n]+?)(?<!\s)_(?![\w_])/g;

  function inline(text) {
    const out = [];
    let last = 0;
    const s = String(text);
    // its own regex: bold and links render their text with inline() again (a shared lastIndex would loop)
    const re = new RegExp(INLINE.source, 'g');
    let m;
    while ((m = re.exec(s))) {
      if (m.index > last) out.push(document.createTextNode(s.slice(last, m.index)));
      if (m[1]) out.push(el('code', '', [m[2].trim() || m[2]]));
      else if (m[3] || m[4]) out.push(el('strong', '', inline(m[3] || m[4])));
      else if (m[5]) out.push(el('s', '', inline(m[5])));
      else if (m[6]) {
        const a = el('span', 'md-link', inline(m[6]));
        a.title = m[7];
        out.push(a);
      } else if (m[8] || m[9]) out.push(el('em', '', inline(m[8] || m[9])));
      last = re.lastIndex;
    }
    if (last < s.length) out.push(document.createTextNode(s.slice(last)));
    return out;
  }

  const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.includes('-');
  const cells = (l) => {
    let t = l.trim();
    if (t.startsWith('|')) t = t.slice(1);
    if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
    return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  };
  const LIST = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;

  /** Markdown text -> a <div class="md"> of DOM nodes. */
  function render(text, opts = {}) {
    const root = el('div', `md${opts.cls ? ` ${opts.cls}` : ''}`);
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    let i = 0;
    let para = [];
    const flush = () => {
      if (!para.length) return;
      const p = el('p');
      para.forEach((l, k) => {
        if (k) p.append(el('br'));
        p.append(...inline(l.trim()));
      });
      root.append(p);
      para = [];
    };
    while (i < lines.length) {
      const line = lines[i];
      // fenced code
      const fence = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)/);
      if (fence) {
        flush();
        const close = fence[1];
        const body = [];
        i += 1;
        while (i < lines.length && !lines[i].trim().startsWith(close)) body.push(lines[i++]);
        i += 1;
        const pre = el('pre', 'md-code', [el('code', '', [body.join('\n')])]);
        if (fence[2]) pre.dataset.lang = fence[2];
        root.append(pre);
        continue;
      }
      if (!line.trim()) {
        flush();
        i += 1;
        continue;
      }
      // heading
      const hd = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (hd) {
        flush();
        root.append(el(`h${Math.min(6, hd[1].length + 2)}`, 'md-h', inline(hd[2])));
        i += 1;
        continue;
      }
      // rule
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flush();
        root.append(el('hr'));
        i += 1;
        continue;
      }
      // table: a row with pipes, then a separator
      if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        flush();
        const head = cells(line);
        const align = cells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : ''));
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
        const th = el('tr', '', head.map((c, k) => {
          const x = el('th', '', inline(c));
          if (align[k]) x.style.textAlign = align[k];
          return x;
        }));
        const body = rows.map((r) => el('tr', '', head.map((_, k) => {
          const x = el('td', '', inline(r[k] || ''));
          if (align[k]) x.style.textAlign = align[k];
          return x;
        })));
        root.append(el('div', 'md-table', [el('table', '', [el('thead', '', [th]), el('tbody', '', body)])]));
        continue;
      }
      // quote
      if (/^\s*>/.test(line)) {
        flush();
        const body = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
        const q = render(body.join('\n'));
        q.className = 'md-quote';
        root.append(q);
        continue;
      }
      // list (one level of nesting by indent)
      const lm = line.match(LIST);
      if (lm) {
        flush();
        const stack = [];
        const open = (ordered, indent, start) => {
          const list = el(ordered ? 'ol' : 'ul');
          if (ordered && start > 1) list.start = start;
          if (stack.length) {
            const li = stack[stack.length - 1].list.lastElementChild;
            (li || stack[stack.length - 1].list).append(list);
          } else root.append(list);
          stack.push({ list, indent, ordered });
        };
        while (i < lines.length) {
          const m = lines[i].match(LIST);
          if (!m) {
            // a continuation line of the last item
            if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && stack.length) {
              const li = stack[stack.length - 1].list.lastElementChild;
              if (li) li.append(el('br'), ...inline(lines[i].trim()));
              i += 1;
              continue;
            }
            break;
          }
          const indent = m[1].replace(/\t/g, '  ').length;
          const ordered = /\d/.test(m[2]);
          while (stack.length && indent < stack[stack.length - 1].indent) stack.pop();
          if (!stack.length || indent > stack[stack.length - 1].indent) open(ordered, indent, parseInt(m[2], 10) || 1);
          else if (stack[stack.length - 1].ordered !== ordered) {
            stack.pop();
            open(ordered, indent, parseInt(m[2], 10) || 1);
          }
          const task = m[3].match(/^\[([ xX])\]\s+(.*)$/);
          const li = el('li', task ? `md-task${task[1] !== ' ' ? ' on' : ''}` : '', inline(task ? task[2] : m[3]));
          stack[stack.length - 1].list.append(li);
          i += 1;
        }
        continue;
      }
      para.push(line);
      i += 1;
    }
    flush();
    return root;
  }

  /** One line of Markdown, inline only (for titles, questions, short summaries). */
  function renderInline(text, tag = 'span', cls = '') {
    return el(tag, cls, inline(String(text || '').replace(/\s*\n\s*/g, ' ')));
  }

  /** Plain text of Markdown: for tooltips and one-line previews. */
  function plain(text) {
    return String(text || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/^\s*\|?\s*:?-{2,}.*$/gm, '')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '· ')
      .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, '$1$2')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\|/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  window.MD = { render, renderInline, plain };
})();
