import DOMPurify from "dompurify";
import { Marked } from "marked";
import { createEffect } from "solid-js";

function escapeText(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const markdown = new Marked({
  async: false,
  breaks: true,
  gfm: true,
  renderer: {
    html({ text, block }) {
      const escaped = escapeText(text);
      return block ? `<p>${escaped}</p>` : escaped;
    },
    image({ text }) {
      return escapeText(text);
    },
    heading({ depth, tokens }) {
      const level = Math.min(depth + 2, 6);
      return `<h${level}>${this.parser.parseInline(tokens)}</h${level}>`;
    },
    checkbox({ checked }) {
      return checked ? "☑ " : "☐ ";
    },
  },
});

export function Markdown(props: { source: string }) {
  let root!: HTMLDivElement;
  createEffect(() => {
    const html = markdown.parse(props.source, { async: false });
    const fragment = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: [
        "p", "br", "h3", "h4", "h5", "h6", "strong", "em", "del", "a", "blockquote",
        "ul", "ol", "li", "hr", "code", "pre", "table", "thead", "tbody", "tr", "th", "td",
      ],
      ALLOWED_ATTR: ["href", "title", "start", "align"],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    });
    for (const code of fragment.querySelectorAll("pre")) {
      code.tabIndex = 0;
      code.setAttribute("aria-label", "Code block");
    }
    for (const table of fragment.querySelectorAll("table")) {
      const scroll = document.createElement("div");
      scroll.className = "markdown-table";
      scroll.tabIndex = 0;
      scroll.setAttribute("role", "region");
      scroll.setAttribute("aria-label", "Scrollable table");
      table.replaceWith(scroll);
      scroll.append(table);
    }
    root.replaceChildren(fragment);
  });
  return <div class="markdown-copy" ref={root} />;
}
