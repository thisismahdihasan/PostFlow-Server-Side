import { Request, Response } from 'express';
import catchAsync from '../../utils/catchAsync';
import { findUserByFirebaseUid } from '../user/user.service';
import {
  getApifyResources as fetchApifyResources,
  refreshApifyResources as runApifyRefresh,
} from './apifyResource.service';

const requireAdminAccess = async (req: Request, res: Response): Promise<boolean> => {
  const uid = req.user?.uid;
  if (!uid) {
    res.status(401).json({ message: 'Unauthorized' });
    return false;
  }
  const user = await findUserByFirebaseUid(uid);
  if (!user || user.status !== 'approved' || user.role !== 'admin') {
    res.status(403).json({ message: 'Forbidden: Admin access required' });
    return false;
  }
  return true;
};

export const getApifyResources = catchAsync(async (req: Request, res: Response) => {
  if (!(await requireAdminAccess(req, res))) return;
  const data = await fetchApifyResources();
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json(data);
});

export const refreshApifyResources = catchAsync(async (req: Request, res: Response) => {
  if (!(await requireAdminAccess(req, res))) return;
  const data = await runApifyRefresh();
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json(data);
});
