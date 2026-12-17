import { access, coordinate } from '../../../src/coordinator.mjs';

try {
  const [, , session, request] = process.argv;
  console.log(request ? coordinate(session, JSON.parse(request)) : access(session).role);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
