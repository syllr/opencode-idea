import {describe, expect, it} from 'vitest';

import {appendPlanGuidance, planDirectory} from './plan.js';

describe('appendPlanGuidance', () => {
    it('appends the plan skills hint to selected instructions once and leaves unselected alone', () => {
        const planDir = planDirectory();
        const agent = {instructions: {selected: 'You are in Plan mode.', unselected: 'left it'}};

        expect(appendPlanGuidance(agent, planDir)).toBe(true);
        expect(agent.instructions.selected.startsWith('You are in Plan mode.')).toBe(true);
        expect(agent.instructions.selected).toContain(planDir);
        expect(agent.instructions.unselected).toBe('left it');

        expect(appendPlanGuidance(agent, planDir)).toBe(false);
    });

    it('does nothing when the agent has no selected instructions', () => {
        expect(appendPlanGuidance({}, planDirectory())).toBe(false);
        expect(appendPlanGuidance({instructions: {}}, planDirectory())).toBe(false);
    });
});
