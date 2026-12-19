import type { MermaidConfig } from 'mermaid'
import type { ThemeMode } from '@/uiTypes'

/**
 * Mermaid configuration for diagrams rendered from untrusted GFS Markdown
 * (spec 140). `strict` disables click handlers and sanitizes labels;
 * `htmlLabels: false` keeps flowchart-style labels as SVG text instead of
 * `foreignObject` HTML (some diagram types, such as journey, always draw their
 * text in `foreignObject`; under `strict` that text is sanitized);
 * `suppressErrorRendering` stops Mermaid from adding its own error graphic.
 *
 * `secure` lists the keys a diagram's own `%%{init}%%` directive or front
 * matter may not override. It repeats Mermaid 12.3.0's defaults (`secure`,
 * `securityLevel`, `startOnLoad`, `maxTextSize`, `suppressErrorRendering`,
 * `maxEdges`) and adds the label, theme, CSS and font keys, so the settings
 * above stay locked even if the preview's directive gate were bypassed. This
 * and the gate are defence in depth: diagram syntax without settings (CSS
 * `classDef`, image shapes) can still make the live render request a URL, and
 * the control for `file:` hosts is the main-process file-host request guard.
 */
export const GFS_MERMAID_CONFIG: MermaidConfig = {
  startOnLoad: false,
  securityLevel: 'strict',
  theme: 'neutral',
  htmlLabels: false,
  suppressErrorRendering: true,
  secure: [
    'secure',
    'securityLevel',
    'startOnLoad',
    'maxTextSize',
    'suppressErrorRendering',
    'maxEdges',
    'htmlLabels',
    'theme',
    'themeCSS',
    'themeVariables',
    'fontFamily',
    'altFontFamily',
    'darkMode',
    'look',
  ],
}

// Tune defaults with insufficient border contrast on the diagram surfaces.
// Mermaid's per-diagram style and class definitions continue to take precedence.
export const GFS_MERMAID_APPEARANCE_CONFIG = {
  light: {
    theme: 'neutral',
    themeVariables: {
      gradientStart: '#626870',
      gradientStop: '#70757d',
      actorBorder: '#70757d',
      actorLineColor: '#70757d',
    },
  },
  dark: {
    theme: 'dark',
    themeVariables: { gradientStop: '#9298a2' },
  },
} satisfies Record<ThemeMode, MermaidConfig>

/** Prefix of the element id passed to `mermaid.render`; a counter keeps it unique. */
export const GFS_MERMAID_RENDER_ID_PREFIX = 'gfs-mermaid-'

/** Info-string language (first word) that marks a fence as a Mermaid diagram. */
export const GFS_MERMAID_LANGUAGE_CLASS = 'language-mermaid'
