import { Circle, CircleCheck, LoaderCircle } from 'lucide-react'
import type { TaskEntry } from '@shared/transcript'
import './TaskList.css'

export function TaskList({ tasks }: { tasks: TaskEntry[] }) {
  if (tasks.length === 0) return null
  const done = tasks.filter((task) => task.status === 'completed').length
  return (
    <div className="task-list">
      <div className="task-list__progress" aria-hidden="true">
        <span style={{ width: `${Math.round((done / tasks.length) * 100)}%` }} />
      </div>
      <ul className="task-list__items" aria-label={`${done} of ${tasks.length} tasks done`}>
        {tasks.map((task) => (
          <li key={task.id} className={`task-list__item task-list__item--${task.status}`}>
            {task.status === 'completed' ? (
              <CircleCheck size={14} aria-label="Done" />
            ) : task.status === 'in_progress' ? (
              <LoaderCircle size={14} className="task-list__spin" aria-label="In progress" />
            ) : (
              <Circle size={14} aria-label="Not started" />
            )}
            <span className="task-list__text">
              {task.status === 'in_progress' && task.activeForm ? task.activeForm : task.subject}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
