import { Router } from 'express';
import { verifyFirebaseToken } from '../../middleware/auth.middleware';
import { getApifyResources, refreshApifyResources } from './apifyResource.controller';

const router = Router();

router.get('/', verifyFirebaseToken, getApifyResources);
router.post('/refresh', verifyFirebaseToken, refreshApifyResources);

export default router;
