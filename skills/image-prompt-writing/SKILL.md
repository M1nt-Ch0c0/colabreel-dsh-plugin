---
name: image-prompt-writing
description: Write positive image generation and multi-image editing prompts for Qwen-Image-2.1, FLUX.2, and ComfyUI. Use when composing or rewriting image prompts with subject details, framing, lighting, materials, or multi-reference labels (图1, 图2...).
---

# Image Prompt Writing

## Rules

1. Output a single positive prompt ready for image generation. Never include explanations, headings, quotes, markdown fences, or negative prompts.
2. Specify concrete visual elements: subject details, pose and attire, framing and shot type, lighting quality, lens depth of field, materials, and atmosphere.
3. When reference images (`图1`, `图2`, …) are attached:
   - Inspect every reference image carefully and ground the prompt in actual observed visual details.
   - Explicitly state which character, clothing, scene, or material traits are preserved and which parts are modified or merged.
   - Distinguish each reference clearly by `图1`, `图2`, etc.
   - When using ComfyUI image-to-image templates (`flux` / `sd-generic`), keep `comfy.denoise < 1.0` (e.g. `0.55–0.75`); `denoise = 1.0` overwrites the reference latent.

## Portrait, Pose & Model Notes

- Avoid stiff "attention" phrasing (front-facing standing straight, feet shoulder-width, arms hanging straight down) — describe weight distribution, active hand gestures, and torso/camera angle instead.
- For vertical portraits, avoid forcing full head-to-toe framing unless needed (the face shrinks to ~1/12 frame height); prefer medium / two-thirds framing for facial detail.
- Prefer concrete rooms, surfaces, and foreground/background props over bare "plain/light-gray studio backdrop" unless explicitly requested.
- Avoid combining lying/reclining poses (supine/prone/side-lying) with physical-coordinate camera descriptions (e.g. "35cm above floor, tilted down 20 degrees") in wide landscape frames — prefer standard cinematic framing, standing/kneeling poses, video last-frame extraction, or local inpainting.
- Model behavior: finetuned checkpoints differ systematically from base weights in lighting/composition priors; structural LoRAs alter shape without improving fine texture and high weights shift facial likeness; stacking multiple LoRAs causes mutual interference — keep LoRA count and scale conservative.
- Consistency asymmetry: image models excel at framing and scene layout, while video models are stronger at holding character identity than background stability.
