# PocketMic — UI/Design Direction

Sources studied: SmoothUI, Cult UI, React Bits, Mobbin. Notes and decisions below.

## 1. First, the hard fact

All three component libraries are **React + Tailwind + a motion library** (Motion/Framer or GSAP/WebGL).
PocketMic is **vanilla HTML/CSS/JS inside WebView2** with no bundler. That is on purpose: the whole app
is ~3 MB and must stay light.

So we **port techniques, not packages**. We rewrite in CSS, Canvas 2D and small JS springs.

| Library | License | Can we copy code? | Use for |
| --- | --- | --- | --- |
| SmoothUI | MIT | Yes, with attribution | Motion recipes, AI/a11y patterns |
| Cult UI | MIT | Yes, with attribution | Halo family, Dynamic Island, texture |
| React Bits | MIT + Commons Clause | **No** — the license forbids "a ported version" | Technique/look only, no copied code |
| Mobbin | Screenshot library (login for full access) | N/A, it is reference only | Mobile layouts, real-app patterns |

This matters for an MIT open-source repo. Copying React Bits into PocketMic would break its license.

## 2. What I actually looked at

- **SmoothUI Siri Orb** — six conic gradients rotate over one CSS `--angle`, and a live `amplitude`
  drives scale/desaturation. States: idle, listening, thinking, streaming, done, error. Respects
  `prefers-reduced-motion`. This is the single most useful find for us.
- **Cult UI Dynamic Island** — a shell that morphs width/height/radius between 14 named presets, with
  per-state content that enters/exits on the same spring. Use case: status, not decoration.
- **Cult UI Halo Progress / Halo Switch** — spring fill on a slim track, gradient rim, 44 px touch target.
- **React Bits Orb** — a glowing conic ring, real WebGL, cursor-reactive. Beautiful, but it is a hero
  background, not a control. Also license-blocked for us. Take the **shape**, not the code.
- **SmoothUI Animated Progress Bar** — determinate + indeterminate, plain and calm.
- **Mobbin** — the browsable apps are Linear, Granola, Opal, Claude, Luma, Spotify: dark, quiet,
  one accent, big type, no decoration for its own sake. That is the neighbourhood we want.

## 3. Verdict: what to take, what to drop

### Take

1. **The ring as the only living element.** One canvas, one object. It breathes with the real
   microphone level. Nothing else on the screen moves on its own.
2. **Dynamic-Island style status.** Connection state is a pill that morphs in place (waiting →
   connected → live → error) instead of a toast or a modal. Cult UI's preset idea, our own presets.
3. **Spring, not linear.** Every size/position change uses a spring integrator
   (stiffness ≈ 260, damping ≈ 26). Color/opacity stays fast: 160–180 ms.
4. **Grain and hairlines.** A 3% static film grain layer + 1 px `#1B1F26` rules. This is what stops
   the "flat generated card" look. Cult UI Texture Overlay / React Bits Noise, implemented as one
   tiling SVG `feTurbulence` layer at low opacity — no per-frame cost.
5. **Siri-Orb state language.** idle / listening / live / error maps exactly to our mic states. The
   orb desaturates when idle, swells when live, shakes once (< 200 ms) on error.
6. **Mono numerals.** Buffer, rate, sent bytes in `ui-monospace`, tabular. It reads as equipment.
7. **Reduced motion path** — rotation off, amplitude reactivity off, instant state changes.

### Drop

- Purple/blue neon gradients and glowy borders. That is the "AI slop" signature.
- Glassmorphism everywhere. `backdrop-filter` is expensive on phones and we are a real-time app.
- 3 identical feature cards, emoji icons, gradient headline text, floating blur blobs.
- Scroll-triggered reveals: this app has no scrolling worth animating.
- Copying React Bits code (license) or shipping React at all (weight).
- Decorative WebGL. Shaders cost battery and can starve the audio thread on weak phones.

## 4. The look: "studio instrument"

Not a chat app with a mic button. A piece of audio hardware on screen.

**Color**

| Token | Value | Use |
| --- | --- | --- |
| `--ink` | `#07080A` | page |
| `--surface` | `#0E1014` | cards |
| `--line` | `#1B1F26` | hairlines |
| `--text` | `#EDF1F5` | primary text |
| `--muted` | `#868F9B` | labels, secondary |
| `--signal` | `#5BF0C0` | live state, ring, accent |
| `--warn` | `#FFB020` | buffer too large, drops |
| `--error` | `#FF7A6B` | errors, denied mic |

One accent. Mint means "audio is flowing". Nothing else is colored.

**Type**

- Display/UI: bundled variable sans (Inter Tight or Geist, subset woff2 ≈ 30 KB) — tight tracking,
  `-0.01em` to `-0.02em` on headings.
- Labels: 10–11 px, uppercase, `0.12em` letter-spacing, muted.
- Numbers: `ui-monospace`, tabular. Never proportional.
- No third font. No display serif. No italics.

**Space**

- 4 px base grid; screen padding 22 px on mobile, 28 px on desktop.
- Max 2 cards on desktop. One primary action per screen.
- Tap targets ≥ 44 px (Cult UI's halo switch does the same).
- Radii: 14 px cards, 999 px pills. Never mixed arbitrarily.

## 5. Screen by screen

### Phone page

```
POCKETMIC                              ● waiting
                 ╭──────────╮
              ╭──┤   ring   ├──╮        ← canvas: 2 conic gradients + bloom,
              │  │  (mic)   │  │          radius follows smoothed RMS
              ╰──┤          ├──╯
                 ╰──────────╯
        Tap to send this phone's mic

   BUFFER 42ms   RATE 48k   SENT 1.2MB
```

- Ring: track at 10% `--signal`, lit arc grows with level, soft outer glow when live only.
- Button press: scale 0.97 with spring, halo expands once.
- Live state: the pill in the header morphs to `● live` (island idea, small scale).
- Error: ring desaturates, pill turns `--error`, one shake, plain-language hint under the button.
- Idle: everything still. No ambient animation when not streaming (saves battery).

### Desktop panel

```
POCKETMIC                                    ● phone connected

┌ AUDIO OUTPUT ────────────────┐  ┌ SCAN TO CONNECT ─┐
│ [Speakers ▾]                 │  │   ▓▓▓ QR ▓▓▓     │
│ ▁▂▃▅▇ level (spring)         │  │ 192.168.1.20     │
│ 42 ms   48.0 kHz   0 drops   │  │ [Copy link]      │
└──────────────────────────────┘  └──────────────────┘
```

- Same two cards, no more. The QR is the second job of the screen, not a modal.
- Device select: native `<select>` (fast, accessible) with custom styling.
- Level bar: spring-smoothed, muted-until-live, amber above −6 dBFS.
- Header pill morphs: `waiting` → `phone connected` → `live · 3 min`.
- No sidebar. No tabs. No settings page.

## 6. Motion spec

| Motion | Value |
| --- | --- |
| UI morph (pill, card) | spring, stiffness 260, damping 26 |
| Level meter | spring, stiffness 400, damping 30 |
| Color / opacity | 160 ms, `cubic-bezier(0.22, 1, 0.36, 1)` |
| Press | scale 0.97, 90 ms out, spring back |
| Content enter | 12 px rise + fade, 220 ms, 40 ms stagger |
| Error shake | 3 steps, 160 ms total, 4 px |
| Ring idle | no animation at all |
| Ring live | 2 conic layers at 9°/s and −14°/s, amplitude-scaled |

## 7. Performance budget (non-negotiable)

- Canvas draws only while streaming; idle = single static frame, `requestAnimationFrame` stopped.
- Only `transform`, `opacity` and canvas pixels animate. Never `box-shadow`, `filter` or `width` on
  the hot path.
- No `backdrop-filter`. Grain is one static tiled layer.
- Audio callback never touches the DOM, never locks on anything the UI holds.
- Target: < 2 ms per frame of JS, < 2% CPU idle on the desktop window.
- All animation lives behind `prefers-reduced-motion` checks.

## 8. Build order for the redesign

1. Tokens + grain + type in `web/style.css` (shared by phone and desktop).
2. Ring canvas rewritten: conic ring, amplitude-driven, idle stop, reduced-motion path.
3. Header pill → island morph (3 presets: waiting / connected / error).
4. Desktop panel: restyle, spring meter, device select, QR card.
5. Phone page: restyle, press spring, error shake, one-line hints.
6. Check with slow 3G-throttled CPU on the panel; measure FPS while streaming.

Nothing in this direction needs a new dependency, a font CDN, or a framework.
