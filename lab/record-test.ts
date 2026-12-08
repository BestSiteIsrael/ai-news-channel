// Lab: record a public walkthrough with the recorder (cloud mode) and save it to lab-out/.
import { record } from '../src/record/station.ts';
import type { RecPlan } from '../src/record/types.ts';

const plan: RecPlan = {
  requiresLogin: [],
  steps: [
    { id: 's1', action: 'goto', url: 'https://github.com/anthropics/skills', note: 'Open the official Agent Skills repository' },
    { id: 's2', action: 'scroll', note: 'Scroll to the README', optional: true },
    { id: 's3', action: 'scroll', target: 'Creating a Basic Skill', note: 'Find how a skill is built', optional: true },
    { id: 's4', action: 'scroll', target: 'anthropics/skills', note: 'Back to the top', optional: true },
    { id: 's5', action: 'click', target: 'skills', note: 'Open the skills folder' },
    { id: 's6', action: 'click', target: 'pdf', note: 'Open the PDF skill', optional: true },
    { id: 's7', action: 'click', target: 'SKILL.md', note: 'Open the SKILL.md file', optional: true },
    { id: 's8', action: 'scroll', note: 'Read the instructions', optional: true },
  ],
};
const rec = await record(plan, { episodeId: 'lab', outDir: 'lab-out', where: 'cloud' });
console.log(JSON.stringify(rec, null, 2));
