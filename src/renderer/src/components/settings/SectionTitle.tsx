import React from 'react'
import { Typography } from 'antd'

const { Text } = Typography

/** The settings drawer's section heading (2026-12-07，质感第三档「7 个分区
 *  复制粘贴同一段样式」）：16px semibold + hairline 下边框，七个分区共用这一
 *  个组件——再调标题时改一处，不会再有一处漂移。视觉与被替换的内联样式逐值
 *  相同。 */
export function SectionTitle({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <Text strong style={{ display: 'block', fontSize: 16, marginBottom: 16, paddingBottom: 8, borderBottom: '1px solid var(--pm-border-hairline)' }}>
      {children}
    </Text>
  )
}
