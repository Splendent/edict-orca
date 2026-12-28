import { Workflow } from '../../../src/workflow.mjs';
import { access, coordinateResponse } from '../../../src/coordinator.mjs';

try {
  const [, , session, request] = process.argv;
  if (request === '--check-preview' || request === '--opened-preview') {
    const {role,run}=access(session);
    if (role!=='owner') throw Error('只有太子可以查驗');
    new Workflow(session).mediaPreview(run,process.argv[4],request==='--opened-preview');
  } else console.log(request ? JSON.stringify(coordinateResponse(session, JSON.parse(request))) : access(session).role);
} catch (error) {
  console.error(error.message.slice(0,4096));
  process.exitCode = 1;
}
