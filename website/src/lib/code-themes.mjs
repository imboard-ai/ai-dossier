// Syntax-highlighting themes, shared by the docs (astro.config.mjs) and the home page example.
// The dark one is imported from @shikijs/themes 3 because version 4 changed its colors.
import githubDarkDefault from '@shikijs/themes/github-dark-default';

export const codeThemes = { light: 'github-light', dark: githubDarkDefault };
