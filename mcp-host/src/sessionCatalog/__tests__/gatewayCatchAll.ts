/**
 * What the workflow-approval gateway answers on a route it does not have yet
 * (a gateway configmap older than the session catalog routes): its catch-all
 * `location / { return 403; }` with nginx's built-in page. The body is the
 * exact output of the gateway's image (nginx:1.30.7-alpine) for that location,
 * captured with `server_tokens` at its default as in the gateway's config.
 * gatewayCatchAll.test.ts pins those premises against the deployed manifests:
 * if the gateway stops being nginx, or the catch-all or an `error_page 403`
 * changes, recapture it. A version bump needs nothing: only the version line
 * of the page changes, and any body without a contract error classifies the same.
 */

export const GATEWAY_CATCH_ALL_403_BODY =
  '<html>\r\n' +
  '<head><title>403 Forbidden</title></head>\r\n' +
  '<body>\r\n' +
  '<center><h1>403 Forbidden</h1></center>\r\n' +
  '<hr><center>nginx/1.30.7</center>\r\n' +
  '</body>\r\n' +
  '</html>\r\n'

/** The answer as the fake networks serve it: a string body is raw text, as `fetch` reads it. */
export function gatewayCatchAll403(): { status: number; body: string } {
  return { status: 403, body: GATEWAY_CATCH_ALL_403_BODY }
}
