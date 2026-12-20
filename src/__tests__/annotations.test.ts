import { describe, expect, it } from 'vitest';
import { ALL_TOOLS } from '../tools/index.js';
import { READ_ONLY_TOOL_NAMES, withReadOnlyHint } from '../tools/annotations.js';
import { SITE_TOOLS } from '../tools/sites.js';
import { HOST_TOOLS } from '../tools/hosts.js';
import { DEVICE_TOOLS } from '../tools/devices.js';
import { ISP_METRICS_TOOLS } from '../tools/isp-metrics.js';
import { SDWAN_TOOLS } from '../tools/sdwan.js';

describe('read-only annotations', () => {
  it('marks every listed tool read-only (every tool in this server is a read)', () => {
    expect(ALL_TOOLS.length).toBeGreaterThan(0);
    for (const tool of ALL_TOOLS) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.annotations?.openWorldHint, tool.name).toBe(true);
    }
  });

  it('covers exactly the site, host, device, ISP and SD-WAN tools', () => {
    const cloudTools = [...SITE_TOOLS, ...HOST_TOOLS, ...DEVICE_TOOLS, ...ISP_METRICS_TOOLS, ...SDWAN_TOOLS];
    expect(cloudTools.map((t) => t.name).sort()).toEqual([...READ_ONLY_TOOL_NAMES].sort());
  });

  it('does not mark a tool that is not on the list', () => {
    const unknown = { name: 'unifi_new_tool', description: 'x', inputSchema: { type: 'object' as const } };
    expect(withReadOnlyHint(unknown)).toBe(unknown);
  });

  it('keeps annotations a tool already has', () => {
    const tool = {
      name: 'unifi_list_sites',
      description: 'x',
      inputSchema: { type: 'object' as const },
      annotations: { title: 'Sites', openWorldHint: false },
    };
    expect(withReadOnlyHint(tool).annotations).toEqual({ title: 'Sites', openWorldHint: false, readOnlyHint: true });
  });
});
