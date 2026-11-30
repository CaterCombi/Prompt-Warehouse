import type { Request, Response, NextFunction } from "express";

type AccountsUser = {
  isAdmin: boolean;
  accountsAccess: boolean;
};

export function requireAccounts(req: Request, res: Response, next: NextFunction): void {
  const user = (req as Request & { user?: AccountsUser }).user;
  if (!user?.isAdmin && !user?.accountsAccess) {
    res.status(403).json({ error: "Accounts Desk access is required." });
    return;
  }
  next();
}
