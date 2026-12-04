import { Queue, QueueEvents, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { processDocumentJob } from './workers.ts';

const REDIS_URL = process.env.REDIS_URL?.trim();
const QUEUE_CONCURRENCY = Number(process.env.QUEUE_CONCURRENCY) || 2;

let connection: IORedis | null = null;
let documentQueue: Queue | null = null;
let documentQueueEvents: QueueEvents | null = null;

function initConnection() {
  if (!REDIS_URL) {
    console.log('REDIS_URL not set - BullMQ queue disabled');
    return;
  }

  connection = new IORedis(REDIS_URL, {
    maxRetriesPerRequest: null,
    retryStrategy: (times) => Math.min(times * 100, 3000),
    lazyConnect: true,
  });

  connection.on('error', (err) => {
    console.error('Redis connection error:', err);
  });

  connection.on('connect', () => {
    console.log('Redis connected for BullMQ');
  });

  documentQueue = new Queue('document-processing', {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 60000,
      },
      removeOnComplete: 100,
      removeOnFail: 50,
    },
  });

  documentQueueEvents = new QueueEvents('document-processing', { connection });

  documentQueueEvents.on('completed', ({ jobId, returnvalue }) => {
    console.log(`Job ${jobId} completed:`, returnvalue);
  });

  documentQueueEvents.on('failed', ({ jobId, failedReason }) => {
    console.error(`Job ${jobId} failed:`, failedReason);
  });

  documentQueueEvents.on('stalled', ({ jobId }) => {
    console.warn(`Job ${jobId} stalled`);
  });

  documentQueueEvents.on('progress', ({ jobId, data }) => {
    console.log(`Job ${jobId} progress:`, data);
  });
}

initConnection();

export async function enqueueDocumentJob(jobData: {
  userId: number;
  documentId: string;
  filename: string;
  fileType: string;
  storagePath: string;
  extractedText: string;
}): Promise<string> {
  if (!documentQueue) {
    throw new Error('Queue not initialized - REDIS_URL not configured');
  }
  const job = await documentQueue.add('process-document', jobData);
  return job.id!;
}

export async function startQueueWorker(): Promise<Worker | null> {
  if (!REDIS_URL || !connection) {
    console.log('REDIS_URL not configured - queue worker not started');
    return null;
  }

  await connection.connect();

  const worker = new Worker(
    'document-processing',
    async (job) => {
      return processDocumentJob(job.data);
    },
    {
      connection,
      concurrency: QUEUE_CONCURRENCY,
    }
  );

  worker.on('completed', (job) => {
    console.log(`Worker completed job ${job.id}`);
  });

  worker.on('failed', (job, err) => {
    console.error(`Worker job ${job?.id} failed:`, err);
  });

  console.log(`Document processing worker started with concurrency ${QUEUE_CONCURRENCY}`);
  return worker;
}

export async function closeQueue(): Promise<void> {
  if (documentQueue) await documentQueue.close();
  if (documentQueueEvents) await documentQueueEvents.close();
  if (connection) await connection.quit();
  console.log('Queue connections closed');
}

export function isQueueEnabled(): boolean {
  return !!REDIS_URL;
}