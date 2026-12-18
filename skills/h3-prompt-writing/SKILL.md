---
name: h3-prompt-writing
description: Write MiniMax H3 video generation prompts for T2VA, I2VA, FL2VA, L2VA, and Ref2VA. Use when rewriting multimodal requests into H3 prompt structures, composing integrated_multimodal_description, overall_soundscape, and non_diegetic_music, aligning keyframes, or defining reference labels for images, videos, and audio.
---

# H3 Prompt Writing

## Workflow

1. Identify the input mode: T2VA, I2VA, FL2VA, L2VA, or full-reference Ref2VA.
2. When rewriting inside ColabReel, call `studio_rewrite_prompt` first to load the authoritative mode guide, current shot materials, and reference images.
3. For base text/keyframe modes, follow the three-section structure (`integrated_multimodal_description`, `overall_soundscape`, `non_diegetic_music`).
4. For full-reference mode, follow the six-section Ref2VA format (`subject_definitions`, `summary`, `retention_analysis`, `detailed_description`, `overall_soundscape`, `non_diegetic_music`).
5. Preserve exact field names, section order, labels, and timing notation.

## Base Modes

- T2VA: build the full audiovisual timeline from text.
- I2VA: start from the first frame and develop forward from it.
- FL2VA: describe the continuous path between the first and last frames.
- L2VA: infer a plausible opening and converge to the supplied last frame.

Use `integrated_multimodal_description`, `overall_soundscape`, and `non_diegetic_music` in that order.

## Full-Reference Mode

Ref2VA rewrites use `subject_definitions`, `summary`, `retention_analysis`, `detailed_description`, `overall_soundscape`, and `non_diegetic_music` in that order. Keep reference labels consistent across all sections.

## Output Rules

- Write rewrite sections in English; preserve dialogue, lyrics, and visible scene text in their original language.
- Describe each shot by composition, subjects, environment, actions, camera, sound, and the exact point where referenced content appears.
- Avoid plot summaries, unresolved reference labels, and timing that does not match the requested duration.

## Tips for Better Results

- Always match the total duration of the description to the requested MiniMax-H3 frame length: 124–345 frames at 24 fps (5.2–14.4 seconds, aligned to `17*n + 5`; standard presets: 124 / 5.2s, 175 / 7.3s, 243 / 10.1s, 345 / 14.4s).
- Keep reference labels consistent (e.g. `<Picture 1>`, `<Video 1>`, `<Audio 1>`) across every section.
- Prefer concrete visual and audio details over abstract words like "cinematic" or "beautiful".
- When using keyframes (I2VA / FL2VA / L2VA), clearly state how the first and/or last frame connects to the timeline.
- Consistency asymmetry: video generation holds character likeness well, but tends to drift on background/environment after 2–3 seconds. For single-scene continuity and multi-segment chains, explicitly anchor key light color temperature/direction, fixed background objects, and spatial layout, and avoid unplanned camera cuts.
- For multi-segment continuation, prefer native `ref2va` (`video_task: "continue"` with `video_from`/`video_round_id`) or `auto_chain` last-frame continuation paired with per-node `scene_index`.
