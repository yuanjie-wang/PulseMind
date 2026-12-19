/**
 * Request → profile identity, single-source.
 *
 * Every policy that must answer "which profile does this wire request belong
 * to?" — the profile-header merge (api-proxy.handler's applyProfileHeaders)
 * and the llm-request hook gate (llm-hook.ts) — resolves through
 * resolveRequestProfile here. Keeping ONE copy of the resolution order is the
 * lesson of the 2026-12-16 hook-switch bug: headers had learned the full
 * order (explicit → URL ownership → active) from a real outage, while the
 * newer hook gate only knew the explicit id — an asymmetric fork that no test
 * caught until a user scenario crossed both features.
 */

import type { AppSettings, LlmProfile } from '../../shared/types/settings'

/** True when the request URL lives under the profile's baseURL (path-boundary
 *  aligned, trailing slashes ignored): `…/v1/chat/completions` matches `…/v1`
 *  but not `…/v11`. */
export function urlMatchesProfileBaseURL(requestUrl: string, baseURL: string): boolean {
  const base = baseURL.trim().replace(/\/+$/, '')
  if (!base) return false
  const url = requestUrl.trim().replace(/\/+$/, '')
  return url === base || url.startsWith(`${base}/`)
}

/** What a caller knows about the request. Everything is optional: the
 *  resolution order exists precisely because non-streaming one-shots (the
 *  adapters' callNonStreaming paths) carry no profileId and must be
 *  identified from the wire request alone. */
export interface RequestProfileHint {
  /** Profile id captured by the caller when it froze the request config (an
   *  agent loop's frozen binding). Wins outright when it resolves; an unknown
   *  id falls through to the URL just like an absent one. */
  profileId?: string
  /** The request's target URL — one-shot calls never carry a profileId and
   *  must follow the provider they post to (the active model is not
   *  necessarily that provider; see ApplyProfileHeadersOptions.url). */
  url?: string
  /** The parsed request body's `model` field, when it carries one. The
   *  disambiguator for several model entries sharing one provider host: the
   *  URL pins only the provider, and model-level fields (`llmHookEnabled`)
   *  need the entry. */
  bodyModel?: string
}

/**
 * The ONE resolution order: explicit profileId → URL ownership (longest
 * baseURL wins) with body-model disambiguation → the globally active model.
 * `undefined` means the request resolved to NO profile at all; each consumer
 * applies its own default from there (the hook gate runs the hook — fail-open;
 * header merging skips the merge).
 */
export function resolveRequestProfile(
  settings: Pick<AppSettings, 'profiles' | 'activeProfileId'>,
  hint: RequestProfileHint,
): LlmProfile | undefined {
  const profiles = settings.profiles ?? []
  const explicit = hint.profileId ? profiles.find((p) => p.id === hint.profileId) : undefined
  if (explicit) return explicit
  const urlMatched = hint.url
    ? profiles
        .filter((p) => urlMatchesProfileBaseURL(hint.url!, p.baseURL ?? ''))
        .sort((a, b) => (b.baseURL ?? '').length - (a.baseURL ?? '').length)
    : []
  const modelMatched =
    hint.bodyModel !== undefined ? urlMatched.find((p) => p.model === hint.bodyModel) : undefined
  return modelMatched ?? urlMatched[0] ?? profiles.find((p) => p.id === settings.activeProfileId)
}
