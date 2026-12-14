/**
 * Fixed artwork choices for the SuperFish dual-layer whale.
 *
 * The numeric contract is the official DSH one and is part of the design, not a
 * deployment setting: 0.65 peak fill, 7 CSS px lettering, 24 fps redraw ceiling and a
 * 5700 ms breach. Only the phrase pool is SuperFish-authored: the official code
 * fragments that fit a Cordis-like plugin brain are kept verbatim, and the rest is
 * re-inked as SuperFish's own vocabulary (second brain / memory / skills / MCP / hash chain)
 * so the code-filled breach reads as *this* product, not a copy of the host's home page.
 */

/** Visual parameters shared by the dot and code fills. */
export interface WhaleArtwork {
  /** Maximum fill opacity, multiplied by each frame's water and highlight attenuation. */
  readonly activeOpacity: number
  /** Word size in CSS pixels. */
  readonly fontSize: number
  /** Authored artwork content, drawn verbatim as complete terms or sentences. */
  readonly phrases: readonly string[]
  /** Maximum canvas redraw frequency. */
  readonly frameRate: number
  /** One click's total lifetime in milliseconds. */
  readonly rippleDurationMs: number
}

/** The artwork every SuperFish whale layer paints from. */
export const SUPERFISH_WHALE_ARTWORK: WhaleArtwork = {
  activeOpacity: 0.65,
  fontSize: 7,
  phrases: [
    "// Second Brain",
    "superfish.remember()",
    "ctx.plugin(Agent)",
    "await session.append(event)",
    "const { skills } = ctx",
    "HASH.CHAIN::OK",
    "MCP.connect()",
    "useSession()",
    "// Everything is a plugin",
    "ctx.effect(() => dispose)",
    "await agent.run()",
    "const tools = ctx.tools",
    "sf.memory.recall(code)",
    "type Context = Harness",
    "return next()",
    "// Memory is a plugin too",
    "yield tool.result",
    "ZONE::AGENT.TEAM",
  ],
  frameRate: 24,
  rippleDurationMs: 5700,
}

/**
 * One atlas geometry, shared by the decoder, the dot pass and the code mask.
 * 137 frames of 192 × 108 cells, twelve columns: red channel = dot radius,
 * green channel = coverage, both normalised to 0…255.
 */
export const WHALE_ATLAS = { width: 192, height: 108, columns: 12, frames: 137 } as const

/** The atlas geometry, as referenced by {@link WhaleArtwork} consumers. */
export type WhaleAtlas = typeof WHALE_ATLAS
