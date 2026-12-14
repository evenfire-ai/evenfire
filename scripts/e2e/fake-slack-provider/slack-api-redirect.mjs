// MINIKUBE ONLY: sends channel-reader's Slack Web API calls to the fake Slack
// provider of the Slack bot identity lane (scripts/e2e/e2e-slack-bot-identity.sh).
//
// channel-reader has no setting for the Slack API root, so the lane loads this
// module into it for the run. reader-preload.cjs replaces the placeholder with
// the fake provider's origin and encodes the module into NODE_OPTIONS; this file
// is never mounted in a pod.
//
// Only requests whose host is exactly `slack.com`, in the options form the Slack
// SDK uses, are redirected. Every other request goes to the real https.request
// with its arguments untouched.
import http from 'node:http'
import https from 'node:https'

const fake = new URL('__FAKE_SLACK_ORIGIN__')
const realRequest = https.request
https.request = function (options, ...rest) {
  const plain = options !== null && typeof options === 'object' && !(options instanceof URL)
  const host = plain ? (options.hostname ?? options.host) : undefined
  if (host !== 'slack.com') return realRequest.call(this, options, ...rest)
  // The agents, the port and the TLS server name belong to the https call.
  const { agent, agents, port, servername, ...kept } = options
  return http.request(
    { ...kept, protocol: 'http:', hostname: fake.hostname, host: fake.hostname, port: fake.port },
    ...rest
  )
}
