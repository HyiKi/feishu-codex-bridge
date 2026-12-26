import { describe, expect, it } from 'vitest';
import {
  BRIDGE_DEVELOPER_INSTRUCTIONS,
  BUSINESS_ELI5_INSTRUCTIONS,
} from '../src/agent/bridge-instructions';

describe('evidence citation contract', () => {
  it('requires evidence excerpts beside log links in every bridge reply', () => {
    expect(BRIDGE_DEVELOPER_INSTRUCTIONS).toContain('给出日志、监控、后台或控制台跳转链接时');
    expect(BRIDGE_DEVELOPER_INSTRUCTIONS).toContain('同时摘录 1–2 条本轮实际读取到的依据');
    expect(BRIDGE_DEVELOPER_INSTRUCTIONS).toContain('只贴链接、只写“查看日志”不算完成说明');
  });

  it('keeps the same requirement in business-facing answers', () => {
    expect(BUSINESS_ELI5_INSTRUCTIONS).toContain('贴日志/监控跳转链接时');
    expect(BUSINESS_ELI5_INSTRUCTIONS).toContain('不能只给链接');
  });
});

describe('export answer contract', () => {
  it('requires inline rows before the file entry in every reply', () => {
    expect(BRIDGE_DEVELOPER_INSTRUCTIONS).toContain('文件是附加交付，不是数据本身');
    expect(BRIDGE_DEVELOPER_INSTRUCTIONS).toContain('结果不超过 30 条时，必须在正文或 feishu-card 文本卡中完整列出全部条目');
    expect(BRIDGE_DEVELOPER_INSTRUCTIONS).toContain('不得只写「已导出」或只给文件链接');
  });

  it('overrides the 3-bullet business limit for export tasks', () => {
    expect(BUSINESS_ELI5_INSTRUCTIONS).toContain('导出/批量查询不受“关键结果最多 3 条”限制');
    expect(BUSINESS_ELI5_INSTRUCTIONS).toContain('结果 ≤30 条时完整展示表格');
    expect(BUSINESS_ELI5_INSTRUCTIONS).toContain('不能只用“已导出”或文件按钮替代数据本身');
  });
});

describe('statistics table contract', () => {
  it('requires a markdown table for multi-point statistics', () => {
    expect(BRIDGE_DEVELOPER_INSTRUCTIONS).toContain('回答包含 3 个及以上时间点');
    expect(BRIDGE_DEVELOPER_INSTRUCTIONS).toContain('必须用 Markdown 表格展示明细');
    expect(BRIDGE_DEVELOPER_INSTRUCTIONS).toContain('不能压成一行');
  });

  it('keeps statistics tables in follow-up answers and overrides the 3-bullet cap', () => {
    expect(BUSINESS_ELI5_INSTRUCTIONS).toContain('统计类回答不受“关键结果最多 3 条”限制');
    expect(BUSINESS_ELI5_INSTRUCTIONS).toContain('同一话题的统计追问也要保留对应明细表');
  });
});
