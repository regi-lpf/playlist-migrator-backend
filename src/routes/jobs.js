import { Router } from 'express';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Create Express router for migration job status endpoints.
 * @param {object} [deps]
 */
export function createJobsRouter({ jobsRepo } = {}) {
  const router = Router();

  router.get('/jobs/:jobId', async (req, res) => {
    const { jobId } = req.params;

    if (!UUID_REGEX.test(jobId)) {
      return res.status(400).json({ error: 'Invalid job ID' });
    }

    try {
      const jobStatus = await jobsRepo.getJobStatus(jobId);
      if (!jobStatus) {
        return res.status(404).json({ error: 'Job not found' });
      }
      return res.status(200).json(jobStatus);
    } catch (error) {
      console.error('Error fetching job status:', error);
      return res.status(500).json({ error: 'Failed to retrieve job status' });
    }
  });

  return router;
}
