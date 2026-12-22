import { defineRailway, project, service } from "railway/iac";

// This lab branch is for a private, ephemeral sandbox only.
export default defineRailway(() => {
  const lab = service("aura-workflow-demo", {
    root: "backend",
    startCommand: "python -u -m app.direct_planner_lab",
  });
  return project("aura-workflow-demo", {resources: [lab]});
});
