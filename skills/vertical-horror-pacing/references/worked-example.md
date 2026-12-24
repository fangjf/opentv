# Worked example: 30-second vertical rules-thriller

Use this as a table-format example; adapt the premise to the user. The core execution boundary and handoff rules are in [SKILL.md](../SKILL.md).

**Intake lock.** Premise: a night-shift pharmacist must not open the delivery hatch after it buzzes twice. The audience should learn that the taped rule now claims the hatch was already opened. Runtime: 30s. Assets: `none`. Platform label: Douyin. Delivery: `9:16`. The note is English because this sample is English; a user-written rule is copied verbatim in their language.

**Rule card.** Verbatim rule: `After two buzzes, leave the hatch shut.` The pharmacist already works under that rule. The audience reads it at 0:00. Reveal fact, shot 6 only: `After two buzzes, leave the hatch shut. You already opened it.`

**Clock.** Six 5s slots. Sum = 30s. Delta = 0. No spoken line, so the dialogue-rate check is waived.

| Shot | Time | Phase | Picture fact | Camera | Sound |
| --- | --- | --- | --- | --- | --- |
| 1 | 0–5 | Rule | Tape on the closed hatch frame, full rule. Room fluorescent and hatch lamp are both cool white | `no move`, ECU, note in the upper third | Ballast hum + paper tick. Motif `on` |
| 2 | 5–10 | Obedience | Both hands on the counter. One buzz. The pharmacist does not turn | `no move`, MS, `comp-vertical-rule-thirds` | Hum stays. One buzzer. Motif `on` |
| 3 | 10–15 | Near-miss | Start pose matches shot 2. End pose: right hand stopped in midair, hatch untouched | `cam-dolly-in-closeup`. `first-last-frame` inside this shot only | Hum stays. Second buzz. Motif `on` |
| 4 | 15–20 | Delay | Holds shot 3's end pose. Eyes stay on the counter. The tape is not shown | `no move`. Not a Dutch angle | Hum gone. No buzzer. Motif `out` |
| 5 | 20–25 | Delay hold | Insert, no person. Hatch lamp still the shot 1 white. Room fluorescent still on. No new fact | `no move` | No buzzer. One relay click the picture does not answer. Motif `out` |
| 6 | 25–30 | Reveal | Same ECU as shot 1. The second sentence is already on the tape at frame 1 | `no move`. Hard cut, not an extend | Paper tick. Motif `altered`. The changed hum returns on the reveal cut |

**Models for this sample, if a later skill generates every slot.** Shots 1, 2, 4, 5, and 6: one keyframe from `google/nano-banana-3/text-to-image` (`$0.017/img`) and `minimax/h3-developer/image-to-video`. Shot 3: two keyframes from the same image model, then `alibaba/happywan/image-to-video` in `first-last-frame`. SFX: `elevenlabs/sfx-v3/text-to-sound-effects` for ballast, buzzer (reused), relay click, and paper. No TTS. No music bed. A 20-second cut drops shots 2 and 5 and keeps rule, near-miss, one delay, and reveal; recalculate cue times from that shorter clock.

**Catalog list-price sketch, not a quote and not spent here.** 7 images × $0.017 = $0.119. Five H3 shots × 5s × $0.015 = $0.375. One HappyWan shot × 5s × $0.045 = $0.225. Four SFX requests × $0.010 = $0.040. Sketch total **$0.759** if nothing is reused from disk. Live `available` and price come from `opentv_list_models`.

**Continuity for this sample.** Every shot uses `comp-vertical-rule-thirds`. Shots 2–5 also use `rhythm-slow-tension`; its pacing instruction is separate from the one camera move in shot 3. Shots 1 and 6 use no rhythm preset, so the model is not asked to morph the tape. Hands never touch the hatch. Shot 3's first frame matches shot 2; the hand moves toward screen-right and stops. Shots 2–4 keep the eyeline on the counter, not on the hatch. Shot 4 adds no picture fact. Shot 5 has no person. The hatch lamp stays the cool white from shot 1, and the room fluorescent stays on, so the shot adds no fact. Shot 6 matches shot 1's frame except for the added clause. No Dutch angle, because the hatch is never opened on screen, so `comp-dutch-suspense` stays unused. Practicals: room fluorescent and hatch lamp stay on through all six shots; only the hum drops out. The hatch lamp does not change color. Threat side: the hatch is screen-right. Wardrobe: one pharmacist, no change. The bottom quarter stays clear; the tape is in the upper third.

## Sound placement for a later production pass

This plan does not stitch audio. The four SFX assets above are source material, not four unbound editor tracks. The editor assigns unbound SFX sequentially to shots 1–4; that would put a sound in the silent fourth shot and omit the final reveal cue.

Prepare/trim each event to its planned duration, then use explicit timeline placement or `opentv_stitch_video` `audioPaths[].startSec` in the later, user-authorized production skill:

| Event | `startSec` | Planned duration | Purpose |
| --- | --- | --- | --- |
| Ballast hum | 0 | 15s | Rule, obedience and near-miss |
| Paper tick | 0 | 1s | Establish the note |
| First buzz | 5 | 1s | Obedience |
| Second buzz | 10 | 1s | Near-miss |
| No sound | 15 | 5s | Deliberate silence: emit no audio entry |
| Relay click | 20 | 1s | Delay hold, with the hum still absent |
| Paper tick | 25 | 1s | Reveal cut |
| Changed hum | 25 | 5s | Altered motif, without a voice explaining the reveal |

The durations are preparation/trim targets, not fields accepted by `audioPaths`. Inspect the prepared clips before stitching so the first hum ends at 15s and cannot bleed across the silent beat. Reuse an asset by scheduling separate entries rather than relying on edge order. With the timeline, trim and position those events equivalently.

For a simpler one-audio-per-shot editor plan, bind each audio node through `scriptShots[i].audioNodeId`. Multiple events within one shot and gaps without an audio node require the explicit timing above. A continuous BGM bed is inappropriate for this example's deliberate silence.

**Sample handoff.** If the user next asks to put this clock on the canvas as idle nodes, hand off to `/storyboard-script` and include this cue sheet. Generation and stitching remain separate, user-authorized steps.
