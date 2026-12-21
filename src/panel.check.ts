import { defineCheck } from 'orca/testing'

export default defineCheck({
  fresh: {
    results: {
      'terminal.list': { terminals: [], truncated: false },
      'terminal.create': { terminalId: 'term_check' },
    },
  },
})
