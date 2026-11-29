/** 图片输入被拒的识别（PLAN-0.5.3 二）。
 *
 *  模型级 vision 开关缺席时是乐观发送（图片照发），是否真的支持只有供应商
 *  说了算——拒法的文案各家不同：Anthropic 报 content block 的 type 不认识，
 *  OpenAI 报 image_url 只被某些模型支持，DeepSeek 兼容端点报 unknown variant
 *  `image_url`，国内网关常给中文「不支持图片输入」。命中时 UI 附一条引导
 *  （去设置里关该模型的「视觉」开关，或换模型），错误本身原样保留。
 *
 *  判据 = 文案点名图片/视觉 + 拒绝语义；显式 400/422 时拒绝语义可缺省
 *  （状态码本身就是拒绝）。宁漏勿错：误报会把无关错误也说成图片问题。
 *  纯函数，桌面 ErrorDisplay 与扩展 ErrorCard 共用。 */
const IMAGE_MENTION = /\bimage(?:_url)?\b|\bvision\b|图片|视觉|多模态/i
const REJECTION =
  /\bnot\s+support|\bunsupported\b|\binvalid\b|\bunknown\b|\bunrecognized\b|\bdoes not (?:accept|support)\b|\bonly supported\b|不支持|无法|只支持|未知/i
const EXPLICIT_STATUS = /\b(?:400|422)\b/

export function isImageUnsupportedError(message: string): boolean {
  if (!IMAGE_MENTION.test(message)) return false
  return EXPLICIT_STATUS.test(message) || REJECTION.test(message)
}