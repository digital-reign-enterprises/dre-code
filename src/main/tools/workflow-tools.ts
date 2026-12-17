import { z } from 'zod'
import type { WorkspaceToolDefinition } from './types'

export function createWorkflowTools(): WorkspaceToolDefinition[] {
  let taskCounter = 0

  const todoWriteTool: WorkspaceToolDefinition = {
    name: 'TodoWrite',
    description: 'Create or update the structured task checklist displayed in the Tasks pane.',
    schema: z.object({
      todos: z
        .array(
          z.object({
            content: z.string().describe('Task title in imperative form.'),
            status: z.enum(['pending', 'in_progress', 'completed']),
            activeForm: z.string().optional().describe('Present-continuous label shown while in_progress.')
          })
        )
        .describe('Full updated checklist of tasks for the current session.')
    }),
    async execute(input) {
      const todos = Array.isArray(input.todos) ? input.todos : []
      return { text: `Updated checklist (${todos.length} item${todos.length === 1 ? '' : 's'}).` }
    }
  }

  const taskCreateTool: WorkspaceToolDefinition = {
    name: 'TaskCreate',
    description: 'Add a single task item to the session checklist.',
    schema: z.object({
      subject: z.string().describe('Short summary of the task.'),
      description: z.string().optional(),
      activeForm: z.string().optional()
    }),
    async execute(input) {
      const id = String(++taskCounter)
      const subject = String(input.subject ?? '').trim() || `Task #${id}`
      return {
        text: `Task #${id} created: ${subject}`,
        structured: { task: { id, subject } }
      }
    }
  }

  const taskUpdateTool: WorkspaceToolDefinition = {
    name: 'TaskUpdate',
    description: 'Update the status or title of a task created with TaskCreate.',
    schema: z.object({
      taskId: z.string(),
      status: z.enum(['pending', 'in_progress', 'completed', 'deleted']).optional(),
      subject: z.string().optional(),
      activeForm: z.string().optional()
    }),
    async execute(input) {
      return { text: `Updated task #${String(input.taskId ?? '')}.` }
    }
  }

  const askUserQuestionTool: WorkspaceToolDefinition = {
    name: 'AskUserQuestion',
    description: 'Ask the user one or more structured clarifying questions with selectable options.',
    schema: z.object({
      questions: z
        .array(
          z.object({
            header: z.string().optional().describe('Short label for the question.'),
            question: z.string().describe('The question to ask the user.'),
            multiSelect: z.boolean().optional(),
            options: z
              .array(
                z.object({
                  label: z.string(),
                  description: z.string().optional()
                })
              )
              .min(2)
              .optional()
          })
        )
        .min(1)
    }),
    async execute(input) {
      const rawAnswers = input.answers
      const answers =
        rawAnswers && typeof rawAnswers === 'object' && !Array.isArray(rawAnswers)
          ? (rawAnswers as Record<string, string>)
          : {}
      const lines = Object.entries(answers).map(([q, a]) => `Q: ${q}\nA: ${a}`)
      return {
        text: lines.length > 0 ? lines.join('\n\n') : 'The user submitted without selecting specific answers.',
        structured: { answers }
      }
    }
  }

  const enterPlanModeTool: WorkspaceToolDefinition = {
    name: 'EnterPlanMode',
    description: 'Switch the session into read-only Plan mode to explore and draft an implementation plan.',
    schema: z.object({}),
    async execute(_input, ctx) {
      await ctx.setPermissionMode('plan')
      return {
        text: 'Entered Plan mode. Mutating file and shell tools are locked until you call ExitPlanMode and the user approves your plan.'
      }
    }
  }

  const exitPlanModeTool: WorkspaceToolDefinition = {
    name: 'ExitPlanMode',
    description: 'Present a markdown implementation plan to the user for approval and leave Plan mode.',
    schema: z.object({
      plan: z.string().describe('Complete markdown implementation plan for the user to review and approve.')
    }),
    async execute() {
      return { text: 'Plan approved by the user. You may now proceed with implementation.' }
    }
  }

  const agentTool: WorkspaceToolDefinition = {
    name: 'Agent',
    description:
      'Delegate a focused research or coding subtask to an isolated sub-agent with its own context window and workspace tools.',
    schema: z.object({
      description: z.string().describe('Short 3-6 word label for the sub-agent task.'),
      prompt: z.string().describe('Detailed self-contained instructions for the sub-agent.')
    }),
    async execute(input, ctx) {
      if (!ctx.spawnSubAgent) {
        return { text: 'Sub-agents are not available inside a nested sub-agent.', isError: true }
      }
      const prompt = String(input.prompt ?? '').trim()
      if (!prompt) return { text: 'prompt is required.', isError: true }
      const summary = await ctx.spawnSubAgent({
        description: typeof input.description === 'string' ? input.description : undefined,
        prompt
      })
      return { text: summary }
    }
  }

  return [
    todoWriteTool,
    taskCreateTool,
    taskUpdateTool,
    askUserQuestionTool,
    enterPlanModeTool,
    exitPlanModeTool,
    agentTool
  ]
}
