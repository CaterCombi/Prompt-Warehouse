import type { Request, Response, NextFunction } from "express";

export function requireManager(req: Request, res: Response, next: NextFunction): void {
  const user = (req as Request & { user?: { username: string } }).user;
  if (user?.username !== "manager") {
    res.status(403).json({ error: "Manager access is required." });
    return;
  }
  next();
}
