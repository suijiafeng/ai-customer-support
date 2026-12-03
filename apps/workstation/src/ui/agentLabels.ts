/** 工作台的工具记录保留原始数据，只在展示层翻译名称和状态。 */
const TOOL_LABELS: Record<string, string> = {
  query_order: '查询订单',
  query_logistics: '查询物流',
  create_ticket: '创建跟进事项',
  change_address: '修改收货地址',
  request_refund: '申请退款',
  transfer_human: '转接人工',
};

const STATUS_LABELS: Record<string, { label: string; tone: string }> = {
  pending: { label: '等待访客确认', tone: 'pending' },
  confirmed: { label: '已确认，处理中', tone: 'pending' },
  done: { label: '已完成', tone: 'done' },
  ok: { label: '执行成功', tone: 'done' },
  cancelled: { label: '已取消', tone: 'muted' },
  failed: { label: '执行失败', tone: 'error' },
  error: { label: '执行失败', tone: 'error' },
  denied: { label: '无权执行', tone: 'error' },
  invalid: { label: '信息不完整', tone: 'error' },
  disabled: { label: '工具已停用', tone: 'muted' },
};

export function agentToolLabel(tool: string): string {
  return TOOL_LABELS[tool] || tool;
}

export function agentStatus(status: string): { label: string; tone: string } {
  return STATUS_LABELS[status] || { label: status, tone: 'muted' };
}
