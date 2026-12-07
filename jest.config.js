module.exports = {
  testEnvironment: 'node',
  // Tests live in test/; lib/ and bin/ are roots so that coverage lists every source file.
  roots: ['<rootDir>/test', '<rootDir>/lib', '<rootDir>/bin'],
  testMatch: ['**/*.test.ts'],
  transform: {
    '^.+\\.tsx?$': ['@swc/jest'],
  },
  // `yarn test:coverage`; the report goes to coverage/ (gitignored).
  collectCoverageFrom: ['lib/**/*.ts', 'bin/**/*.ts'],
  coverageDirectory: 'coverage',
  coverageReporters: ['text-summary', 'text', 'lcov'],
  // About five points under the figures of the day the thresholds were set (97.6 / 95.9 / 100 / 97.8).
  coverageThreshold: { global: { statements: 92, branches: 90, functions: 95, lines: 92 } },
  setupFilesAfterEnv: ['aws-cdk-lib/testhelpers/jest-autoclean'],
};
