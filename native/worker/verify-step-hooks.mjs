import {readFileSync} from 'node:fs';
export function verifyStepHooks(){
  const source=readFileSync(new URL('./Worker.Generated.cs',import.meta.url),'utf8');
  const preflight=source.indexOf('foreach(var item1377');
  const execute=source.indexOf('foreach(var item1406');
  const prepare=source.indexOf('BatchStepTransactions.Prepare(');
  const cancel=source.indexOf('RequestCancellation.ThrowIfCancelled()');
  const transaction=source.indexOf('BatchStepTransactions.Execute(');
  const dispatch=source.indexOf('ProtocolWriter.Step("dispatch",Convert.ToInt32(s.Get(@"index"))+1');
  const complete=source.indexOf('ProtocolWriter.Step("complete",Convert.ToInt32(s.Get(@"index"))+1');
  if(!(preflight>0&&execute>preflight&&prepare>execute&&cancel>prepare&&transaction>cancel&&dispatch>transaction&&complete>dispatch)||source.slice(preflight,execute).includes('ProtocolWriter.Step(')||/BatchAuditRuntime|StepGateMailbox|BatchStepGate/.test(source)||!source.includes('BatchStepTransactions.Abort('))
    throw Error('BATCH_HOOK_MISSING_OR_MISPLACED: preserve transaction, cancellation and actual execution progress; audit gates are retired');
}
