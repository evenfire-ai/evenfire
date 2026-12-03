/** Synthetic upstream names used by AppService in the rendered test. The
 * browser receives actual AppService producer results, built with these names
 * in ProductionComposerMenu.browser.test.tsx; no live user data is used.
 */
export const LONG_PLUGIN_LABEL =
  'plugin_identifier_with_an_unbroken_segment_that_must_wrap_without_clipping_0123456789'
export const LONG_CONNECTOR_LABEL =
  'connector_identifier_with_an_unbroken_segment_that_must_wrap_without_clipping_0123456789'

export const pluginOptions = [
  'short-plugin',
  LONG_PLUGIN_LABEL,
  ...Array.from({ length: 16 }, (_, index) => `scroll-plugin-${index + 1}`),
]
export const connectorOptions = [
  'short-connector',
  LONG_CONNECTOR_LABEL,
  ...Array.from({ length: 16 }, (_, index) => `scroll-connector-${index + 1}`),
]
