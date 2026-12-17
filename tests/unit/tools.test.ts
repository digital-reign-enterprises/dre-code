import { describe, expect, it } from 'vitest'
import { displayPath, permissionHeadline, toolCategory, toolDisplayName, toolFilePath, toolSummary } from '../../src/shared/tools'

describe('toolCategory', () => {
  it('maps built-in tools and MCP tools', () => {
    expect(toolCategory('Bash')).toBe('shell')
    expect(toolCategory('Edit')).toBe('edit')
    expect(toolCategory('Grep')).toBe('search')
    expect(toolCategory('WebFetch')).toBe('web')
    expect(toolCategory('TodoWrite')).toBe('tasks')
    expect(toolCategory('mcp__github__create_issue')).toBe('mcp')
    expect(toolCategory('SomethingNew')).toBe('other')
  })
})

describe('displayPath', () => {
  it('shortens paths inside the working folder, on either slash style', () => {
    expect(displayPath('C:\\proj\\src\\a.ts', 'C:\\proj')).toBe('src/a.ts')
    expect(displayPath('/home/me/proj/src/a.ts', '/home/me/proj/')).toBe('src/a.ts')
    expect(displayPath('C:\\proj', 'c:/proj')).toBe('.')
  })

  it('leaves other paths alone', () => {
    expect(displayPath('/etc/hosts', '/home/me/proj')).toBe('/etc/hosts')
    expect(displayPath('', '/x')).toBe('')
    expect(displayPath('/home/me/project-two/a.ts', '/home/me/project')).toBe('/home/me/project-two/a.ts')
  })
})

describe('toolFilePath', () => {
  it('finds the file a call touches', () => {
    expect(toolFilePath('Edit', { file_path: '/a/b.ts' })).toBe('/a/b.ts')
    expect(toolFilePath('Write', { file_path: '/a/c.ts', content: 'x' })).toBe('/a/c.ts')
    expect(toolFilePath('NotebookEdit', { notebook_path: '/a/n.ipynb' })).toBe('/a/n.ipynb')
    expect(toolFilePath('Bash', { command: 'ls' })).toBeNull()
    expect(toolFilePath('Read', {})).toBeNull()
  })
})

describe('toolSummary', () => {
  it('prefers the description of a shell command, else the command', () => {
    expect(toolSummary('Bash', { command: 'git status', description: 'Show working tree status' })).toBe('Show working tree status')
    expect(toolSummary('Bash', { command: 'git   status\n  -s' })).toBe('git status -s')
  })

  it('shortens long text with an ellipsis', () => {
    const summary = toolSummary('Bash', { command: 'x'.repeat(400) })
    expect(summary.length).toBeLessThanOrEqual(140)
    expect(summary.endsWith('\u2026')).toBe(true)
  })

  it('describes file and search tools', () => {
    expect(toolSummary('Read', { file_path: '/p/src/a.ts' }, '/p')).toBe('src/a.ts')
    expect(toolSummary('Grep', { pattern: 'TODO', path: '/p/src' }, '/p')).toBe('TODO in src')
    expect(toolSummary('Glob', { pattern: '**/*.ts' })).toBe('**/*.ts')
    expect(toolSummary('WebSearch', { query: 'electron fuses' })).toBe('electron fuses')
    expect(toolSummary('TaskUpdate', { taskId: '3', status: 'completed' })).toBe('Task 3 \u2192 completed')
  })

  it('falls back to a common input field for unknown tools', () => {
    expect(toolSummary('mcp__x__y', { query: 'find it' })).toBe('find it')
    expect(toolSummary('mcp__x__y', { count: 3 })).toBe('')
  })
})

describe('names', () => {
  it('formats MCP tool names', () => {
    expect(toolDisplayName('mcp__github__create_issue')).toBe('create_issue (github)')
    expect(toolDisplayName('Bash')).toBe('Bash')
  })

  it('words permission headlines', () => {
    expect(permissionHeadline('Bash')).toBe('Run a command')
    expect(permissionHeadline('Write')).toBe('Write a file')
    expect(permissionHeadline('Edit')).toBe('Edit a file')
    expect(permissionHeadline('mcp__s__t')).toBe('Use t (s)')
  })
})
