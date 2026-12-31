import { describe, expect, it } from 'vitest';
import { classifyPolicy } from '../classify';
import { PolicyInputError } from '../discover';
import { policyRegions } from '../regions';

const file = (content: string, path = 'README.md') => ({ content, path, sha: 'a'.repeat(40) });
describe('CommonMark subset policy regions', () => {
  it.each([0, 1, 2, 3])('ends a contribution section at a sibling with %i spaces', (spaces) => {
    expect(
      classifyPolicy([
        file(`## Contributing\nRun tests.\n${' '.repeat(spaces)}## Usage\nAI is welcome.`),
      ]).ai
    ).toBe('silent');
  });
  it('does not accept four-space headings and retains enclosing scope across nested headings', () => {
    expect(classifyPolicy([file('    ## Contributing\nAI is banned.')]).ai).toBe('silent');
    const a = classifyPolicy([
      file(
        '## Contributing\nAI is welcome.\n### Contributor setup\nRun tests.\n### Restrictions\nAI is banned.\n## Usage\nAI is welcome.'
      ),
    ]);
    expect(a.ai).toBe('unclear');
    expect(a.citations.find((c) => c.ruleId === 'ai-ban-1')?.line).toBe(6);
  });
  it('accepts heading end-of-line, higher-level boundaries and multiple contribution regions', () => {
    const regions = policyRegions(
      file(
        '# Contributing\nNo AI.\n## Details\nNo PRs.\n#\nAI is welcome.\n# Contribution rules\nAssignment required.'
      )
    );
    expect(regions).toHaveLength(2);
    expect(regions[0].lines.map((line) => line.line)).toEqual([1, 2, 3, 4]);
    expect(regions[1].lines[1].line).toBe(8);
  });
  it('only closes matching fences with sufficient length and excludes all fenced text', () => {
    const text =
      '## Contributing\n````text\n~~~\n## Usage\n```\nAI is welcome.\n`````\nAI is banned.';
    const a = classifyPolicy([file(text)]);
    expect(a.ai).toBe('banned');
    expect(a.citations[0].line).toBe(8);
    expect(classifyPolicy([file('~~~\nAI is welcome.\n~~~~\nNo AI.', 'CONTRIBUTING.md')]).ai).toBe(
      'banned'
    );
    expect(classifyPolicy([file('```\nAI is banned.', 'CONTRIBUTING.md')]).ai).toBe('silent');
    expect(classifyPolicy([file('```invalid`info\nAI is banned.', 'CONTRIBUTING.md')]).ai).toBe(
      'banned'
    );
  });
  it('taints the whole touched README region on setext including prior restrictions', () => {
    expect(
      classifyPolicy([
        file(
          '## Contributing\nAI is banned.\nAssignment required.\nDetails\n===\nDraft optional.\nTemplate unchanged.'
        ),
      ])
    ).toMatchObject({
      ai: 'unclear',
      assignment: 'unclear',
      draftRequired: true,
      receiptBlockAllowed: false,
    });
    expect(classifyPolicy([file('## Contributing\nAI is banned.\nDetails\n---')]).ai).toBe(
      'unclear'
    );
    expect(classifyPolicy([file('Contributing\n===\nAI is banned.')]).ai).toBe('silent');
  });
  it('taints HTML blocks without mistaking their contents for heading boundaries', () => {
    const content =
      '## Contributing\nNo AI.\n<!--\n## Usage\nNo assignment.\n-->\nNo PRs.\n## Usage\nDraft optional.';
    expect(classifyPolicy([file(content)])).toMatchObject({
      ai: 'unclear',
      assignment: 'unclear',
      directPr: 'unclear',
      draftRequired: false,
    });
    expect(
      classifyPolicy([file('## Contributing\n<script>\n## Usage\nNo AI.\n</script>\nNo AI.')]).ai
    ).toBe('unclear');
    expect(
      classifyPolicy([file('## Contributing\n<div>\nNo AI.\n\n## Usage\nAI is welcome.')]).ai
    ).toBe('unclear');
    expect(
      classifyPolicy([file('<div>\n# Contributing\nNo AI.\n\n# Contributing\nNo AI.')]).ai
    ).toBe('banned');
  });
  it.each([
    '<!--\n```\n-->',
    '<script>\n~~~\n</script>',
    '<?xml\n```\n?>',
    '<![CDATA[\n~~~\n]]>',
  ])('does not let fence-looking HTML content hide subsequent restrictions: %s', (html) => {
    expect(
      classifyPolicy([
        file(`## Contributing\n${html}\nNo AI.\nDraft required.\nNo extra sections.`),
      ])
    ).toMatchObject({ ai: 'unclear', draftRequired: true, receiptBlockAllowed: false });
    expect(classifyPolicy([file(`${html}\n## Contributing\nNo AI.`)]).ai).toBe('banned');
  });
  it.each([
    '<!DOCTYPE html>',
    '<?xml version="1.0"?>',
    '<![CDATA[placeholder]]>',
  ])('recognizes explicit HTML termination before a contribution heading: %s', (html) => {
    expect(classifyPolicy([file(`${html}\n## Contributing\nAI is banned.`)]).ai).toBe('banned');
  });
  it('retains policy-bearing headings and propagates ambiguity to their topics', () => {
    const content =
      '## Contributing\n### AI contributions are banned.\n### Draft required.\n### Do not modify the template.\n## Usage\nAI is welcome.';
    const a = classifyPolicy([file(content)]);
    expect(a).toMatchObject({ ai: 'banned', draftRequired: true, receiptBlockAllowed: false });
    expect(a.citations.find((citation) => citation.ruleId === 'ai-ban-1')?.line).toBe(2);
    expect(classifyPolicy([file(`${content.split('## Usage')[0]}Details\n===`)])).toMatchObject({
      ai: 'unclear',
      draftRequired: true,
      receiptBlockAllowed: false,
    });
    expect(classifyPolicy([file('## Contributing: no AI.')]).ai).toBe('banned');
  });
  it.each([
    'script',
    'style',
    'pre',
    'textarea',
  ])('recognizes a raw <%s end-of-line opener until its closing tag', (tag) => {
    const html = `<${tag}\n\n## Usage\nNo AI.\nDraft optional.\nTemplate optional.\n</${tag}>`;
    expect(classifyPolicy([file(`## Contributing\n${html}`)])).toMatchObject({
      ai: 'unclear',
      draftRequired: true,
      receiptBlockAllowed: false,
    });
    expect(classifyPolicy([file(html.replace('## Usage', '## Contributing'))]).ai).toBe('silent');
  });
  it.each([
    '## Contributing\n### No AI.\n---',
    '## Contributing\nNo AI.\n```\nexcluded\n```\n---',
    '## Contributing\n- No AI.\n---',
  ])('does not taint thematic breaks after non-paragraph blocks: %s', (content) => {
    expect(classifyPolicy([file(content)]).ai).toBe('banned');
  });
  it.each([
    '***',
    '___',
    '* * *',
    '_ _ _',
    '- - -',
  ])('does not reinterpret consecutive thematic breaks as setext: %s', (marker) => {
    expect(classifyPolicy([file(`## Contributing\nNo AI.\n${marker}\n---`)]).ai).toBe('banned');
  });
  it.each(['<custom'])('does not manufacture an HTML block from %s', (prefix) => {
    expect(
      classifyPolicy([file(`${prefix}\n## Contributing\nNo AI.\nDraft required.\nNo templates.`)])
    ).toMatchObject({ ai: 'banned', draftRequired: true, receiptBlockAllowed: false });
  });
  it('does not let type-7 inline HTML interrupt paragraphs or lose setext continuation', () => {
    expect(classifyPolicy([file('## Contributing\nNo AI.\n<span>\n')]).ai).toBe('banned');
    expect(classifyPolicy([file('## Contributing\nNo AI.\n    continued paragraph\n---')]).ai).toBe(
      'unclear'
    );
  });
  it('does not invent a CommonMark raw-tag terminator from a spaced HTML end tag', () => {
    expect(classifyPolicy([file('<script>\n</script   >\n## Contributing\nNo AI.')]).ai).toBe(
      'silent'
    );
    expect(classifyPolicy([file('## Contributing\n<script>\n</script   >\nNo AI.')]).ai).toBe(
      'unclear'
    );
  });
  it.each([
    'CONTRIBUTING.md',
    'README.md',
  ])('keeps policy text in reference definitions for %s', (path) => {
    const text =
      '[Read policy][policy]\n\n[policy]: /rules "No AI. Draft required. Do not modify the template."';
    expect(
      classifyPolicy([file(path === 'README.md' ? `## Contributing\n${text}` : text, path)])
    ).toMatchObject({ ai: 'banned', draftRequired: true, receiptBlockAllowed: false });
  });
  it('refuses nesting exhaustion instead of dropping restrictions', () => {
    expect(classifyPolicy([file(`${'> '.repeat(17)}No AI.`, 'CONTRIBUTING.md')]).ai).toBe('banned');
    for (const depth of [18, 19, 20, 21, 100]) {
      expect(() =>
        classifyPolicy([
          file(
            `${'> '.repeat(depth)}No AI.\n${'> '.repeat(depth)}Draft required.`,
            'CONTRIBUTING.md'
          ),
        ])
      ).toThrow(PolicyInputError);
    }
  });
  it.each([
    '\u000b',
    '\u000c',
    '\u00a0',
    '\u2003',
  ])('refuses unsupported HTML whitespace %s, but ignores it inside excluded fences', (space) => {
    expect(() => classifyPolicy([file(`<script${space}\n## Contributing\nNo AI.`)])).toThrow(
      PolicyInputError
    );
    expect(
      classifyPolicy([file(`## Contributing\n\`\`\`\n<script${space}\n\`\`\`\nNo AI.`)]).ai
    ).toBe('banned');
  });
  it.each([
    '- ',
    '> ',
    '- > ',
    '- item\n  - ',
  ])('validates container-stripped HTML openers behind %s', (prefix) => {
    for (const space of ['\u000b', '\u000c', '\u00a0', '\u2003']) {
      const text = `${prefix}<script${space}\n  ## Contributing\n  No AI.\n  Draft required.\n  No templates.`;
      expect(() => classifyPolicy([file(text)])).toThrow(PolicyInputError);
      expect(() => classifyPolicy([file(text, 'CONTRIBUTING.md')])).toThrow(PolicyInputError);
    }
  });
  it.each([
    '<!doctype',
    '<!note',
    '<!doctype html>',
    '<span>\u00a0',
    '<span title="x"\u00a0>',
    '<span a\u00a0="b">',
  ])('refuses unsupported whole HTML start syntax: %s', (prefix) => {
    for (const container of ['', '- ']) {
      expect(() =>
        classifyPolicy([
          file(
            `${container}${prefix}\n  ## Contributing\n  No AI.\n  Draft required.\n  No templates.`
          ),
        ])
      ).toThrow(PolicyInputError);
    }
    expect(classifyPolicy([file(`## Contributing\n\`\`\`\n${prefix}\n\`\`\`\nNo AI.`)]).ai).toBe(
      'banned'
    );
  });
  it('refuses unsupported HTML start syntax in setext text inside a container, not in ATX text', () => {
    const opener = '<span a\u00a0="b">';
    expect(() => classifyPolicy([file(`- ${opener}\n  ===\n\n## Contributing\nNo AI.`)])).toThrow(
      PolicyInputError
    );
    expect(classifyPolicy([file(`- # ${opener}\n\n## Contributing\nNo AI.`)]).ai).toBe('banned');
  });
  it.each(['> \t', '>\t', '>  \t'])('validates retained token indentation behind %s', (prefix) => {
    for (const opener of ['<span a\u00a0="b">', '<script\u000b', '<!doctype html>']) {
      expect(() =>
        classifyPolicy([file(`${prefix}${opener}\n> ## Contributing\n> No AI.`)])
      ).toThrow(PolicyInputError);
    }
    expect(
      classifyPolicy([file(`## Contributing\n\`\`\`\n${prefix}<script\u000b\n\`\`\`\nNo AI.`)]).ai
    ).toBe('banned');
  });
});
