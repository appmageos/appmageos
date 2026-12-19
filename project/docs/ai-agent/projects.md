---
title: Projects, Tasks and Documents
description: How agents keep a person's tasks, to-do lists, notes, documents and milestones in Projects.
guide: developer
version: 0.1.0
last_updated: 2026-12-12
maturity: preview
topic_id: agent.projects
token_budget: 500
---

# Projects, tasks and documents

Projects is where a person's work lives: tasks (their to-do list), project
documents (notes, plans, write-ups), milestones and linked folders. Files will
be organized into projects too, so treat Projects as the home for anything a
person is working on. What the lanes, statuses and fields mean for a person:
`docs show guide:user/projects/index`.

- To-dos, reminders without a time and "things I need to do" are tasks here,
  never Calendar events. The Calendar holds events at a time.
- "My to-do list" and "my tasks" are the `default` project. A task, document
  or milestone created without a project id goes there, whichever project is
  active; give a project id only when the person names a project. Listing or
  searching tasks without a project id covers every project, each task with
  its project's id.
- Create a task with only its title (and a status if they gave one): the id
  is made from the title and the lane defaults to backlog. Everyday words for a
  lane ("doing", "finished") are accepted.
- A project, task, document or milestone the person names: `find <name>`
  gives its id and its project's id (any project, not only the active one),
  then act on those ids. Never invent an id. Project documents are not
  files: `files find` and `files list` never see them. Read one with its
  id (`documentRead`) before summarising it or making a Word document of it.
- Every change returns the new revision. Read the item back before saying it
  is done. Comments are added, never edited.
- Building or changing an app, a game or other source in a project folder:
  `docs show agent.create`.

Every Projects command and its inputs: `caps projects` or `os-cfg projects -h`
(the same `projects` commands in `os` and `os-cfg`).
