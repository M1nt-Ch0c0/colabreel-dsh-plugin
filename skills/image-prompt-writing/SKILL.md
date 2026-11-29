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
