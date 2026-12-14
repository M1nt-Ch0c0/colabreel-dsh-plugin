function detectImageMediaType(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return null
}

export async function chatImages(attachments, images = []) {
  const blocks = []
  for (const image of images) {
    if (!attachments || !image?.data_b64) throw new Error('无法读取聊天参考图')
    const data = Buffer.from(image.data_b64, 'base64')
    const mediaType = detectImageMediaType(data)
    if (!mediaType) throw new Error('参考图格式无效')
    if (image.label) blocks.push({ type: 'text', text: String(image.label) })
    blocks.push({ type: 'image', attachment: await attachments.saveImage({ data, mediaType }) })
  }
  return blocks
}

export function encodedPromptImages(images = []) {
  const parts = []
  for (const image of images) {
    if (!image?.data_b64) throw new Error('无法读取聊天参考图')
    const data = Buffer.from(image.data_b64, 'base64')
    const mediaType = detectImageMediaType(data)
    if (!mediaType) throw new Error('参考图格式无效')
    if (image.label) parts.push({ type: 'text', text: String(image.label) })
    parts.push({ type: 'image', mediaType, data: data.toString('base64') })
  }
  return parts
}
