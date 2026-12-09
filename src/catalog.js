/**
 * Model catalog for the lanagent route.
 *
 * Source of truth for WHICH models exist is the vendor's own group listing
 * (`GET /chatbot/v3/model_groups`; since 2026-11-10 it requires the JWT as a
 * bare `Authorization` header — an unauthenticated call is answered with
 * code `-106` "token不存在，请登录" and HTTP 200). Source of truth
 * for their CAPABILITIES is `GET /chatbot/v3/models`, whose 25 definitions are
 * not 1:1 with the six selectable groups — the groups carry only a `group`
 * name, while the definitions are keyed by `model_id`/`name` (for example the
 * `deepseek-v4.1-flash` group resolves server-side to
 * `_deepseek-v4.1-flash-volc200k`, whose `name` is `deepseek-v4-1-flash-260910`).
 * Matching groups to definitions by string identity is therefore unreliable, so
 * capabilities come from the static table below, whose values were read from
 * `/chatbot/v3/models` (design notes §2) and confirmed live by `token_usage`
 * (`used_tokens 16271 / max_token 204800` = 8%).
 *
 * The listing is fetched, cached, and falls back to the static group list when
 * the endpoint is unreachable: a provider route that cannot be selected at all
 * is worse than one advertising a slightly stale catalog.
 *
 * @module src/catalog
 */

/** Models advertised when the catalog endpoint is unreachable. */
export const FALLBACK_GROUP_IDS = [
  'glm-5.3',
  'glm-5.3-flash',
  'deepseek-v4.1-flash',
  'deepseek-v4-flash',
  'qwen-3.8-flash',
  'qwen-3.7-flash',
]

/**
 * Capabilities per selectable group.
 *
 * `max_tokens` is 16384 for every definition the vendor publishes, so output
 * stays capped there; `max_token` (the context window) is 204800 for the
 * 200K variants the groups resolve to.
 */
export const MODEL_METADATA = Object.freeze(Object.fromEntries(
  FALLBACK_GROUP_IDS.map((id) => [id, Object.freeze({ contextWindow: 204800, maxTokens: 16384 })]),
))

const DEFAULT_METADATA = Object.freeze({ contextWindow: 204800, maxTokens: 16384 })

/** Modalities of a group that advertises no image input (or the fallback list). */
export const INPUT_MODALITIES = Object.freeze(['text'])

/**
 * Modalities of a group the vendor flags `vision: true`.
 *
 * The flag comes from the vendor's own listing (every one of the five groups
 * measured 2026-12-09 carries it), and the request body does have an image
 * channel: `messages[].contextList` entries of `{type: "img", content: <data
 * URL>}`, which is exactly what the vendor's Web client sends.
 */
export const IMAGE_MODALITIES = Object.freeze(['text', 'image'])

/**
 * Turn one vendor group row into the entry shape this adapter advertises.
 *
 * `think` is the group's own list of reasoning levels (`["low"]`,
 * `["low","high","max"]`, `["no","low","high","max"]`, `["no","yes"]` on the
 * live service, 2026-12-08). It is carried verbatim: the request body's `think`
 * field takes exactly these strings, and the Web client's 推理等级 selector is
 * built from the same array, so filtering or renaming here would invent a
 * vocabulary the vendor does not have.
 *
 * `vision` is the row's own image flag. When it is true the entry announces the
 * `image` modality, which is what makes DSH hand image blocks to this adapter
 * instead of substituting a text placeholder (see `projectImagesForTextModel`).
 *
 * @param {string} groupId
 * @param {string} [label]
 * @param {unknown} [thinkLevels]
 * @param {unknown} [vision]
 */
function entryFor(groupId, label, thinkLevels, vision) {
  const meta = MODEL_METADATA[groupId] ?? DEFAULT_METADATA
  const levels = Array.isArray(thinkLevels)
    ? thinkLevels.filter((level) => typeof level === 'string' && level.length > 0)
    : []
  return {
    id: groupId,
    name: typeof label === 'string' && label.length > 0 ? label : groupId,
    contextWindow: meta.contextWindow,
    maxTokens: meta.maxTokens,
    inputModalities: vision === true ? IMAGE_MODALITIES : INPUT_MODALITIES,
    ...levels.length === 0 ? {} : { thinkLevels: levels },
  }
}

/** Cached, self-refreshing view of the vendor's selectable models. */
export class LanAgentCatalog {
  /**
   * @param {object} options
   * @param {string} options.baseURL
   * @param {number} [options.ttlMs]
   * @param {Function} [options.fetchImpl] injectable for tests.
   * @param {{info?: Function, warn?: Function, debug?: Function}} [options.logger]
   */
  constructor({ baseURL, ttlMs = 21_600_000, fetchImpl = fetch, logger }) {
    this.baseURL = baseURL.replace(/\/+$/, '')
    this.ttlMs = ttlMs
    this.fetchImpl = fetchImpl
    this.logger = logger
    /** @type {{at: number, models: object[]}|undefined} */
    this.cache = undefined
    /** @type {Promise<object[]>|undefined} */
    this.inflight = undefined
    this.warnedOnce = false
  }

  /** Forget the cached catalog. */
  invalidate() {
    this.cache = undefined
  }

  /**
   * Advertised models, in the vendor's own order.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<object[]>}
   */
  async list(signal) {
    const now = Date.now()
    if (this.cache !== undefined && now - this.cache.at < this.ttlMs) return this.cache.models
    this.inflight ??= this.#fetch(signal).finally(() => { this.inflight = undefined })
    return await this.inflight
  }

  /**
   * Metadata for one exact model id, whether or not it is in the catalog.
   *
   * @param {string} id
   * @returns {Promise<object>}
   */
  async resolve(id) {
    const models = await this.list()
    return models.find((model) => model.id === id) ?? entryFor(id, id)
  }

  /** Fetch the group listing, degrading to the static list on any failure. */
  async #fetch(signal) {
    try {
      const response = await this.fetchImpl(`${this.baseURL}/chatbot/v3/model_groups`, {
        method: 'GET',
        ...signal === undefined ? {} : { signal },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const body = await response.json()
      const rows = Array.isArray(body?.data) ? body.data : []
      const models = rows
        .map((row) => (typeof row?.group === 'string' && row.group.length > 0 ? entryFor(row.group, row.name, row.think, row.vision) : undefined))
        .filter((model) => model !== undefined)
      if (models.length === 0) throw new Error('empty model_groups payload')
      this.cache = { at: Date.now(), models }
      this.warnedOnce = false
      return models
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      if (!this.warnedOnce) {
        this.warnedOnce = true
        this.logger?.warn?.(
          `lanagent: model catalog unavailable (${error instanceof Error ? error.message : String(error)}); using the built-in list`,
        )
      }
      const models = FALLBACK_GROUP_IDS.map((id) => entryFor(id, id))
      // Cache the fallback briefly: a short TTL recovers quickly once the
      // endpoint answers again, while the long TTL keeps steady-state cheap.
      this.cache = { at: Date.now() - Math.max(0, this.ttlMs - 300_000), models }
      return models
    }
  }
}
