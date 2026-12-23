import { processWorkbook, type WorkbookJob } from './workbookAnalysis';

self.onmessage=async ({data}:{data:WorkbookJob})=>{
  try { self.postMessage({value:await processWorkbook(data)}); }
  catch(error){ self.postMessage({error:error instanceof Error?error.message:String(error)}); }
};
