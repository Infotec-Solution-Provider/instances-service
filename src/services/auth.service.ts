import {
  InternalServerError,
  UnauthorizedError,
} from "@rgranatodutra/http-errors";
import { randomUUID } from "crypto";
import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { LoginDto } from "../dtos/login.dto";
import { prisma } from "./prisma.service";

class AuthService {
  private static secret = randomUUID();

  private static async generateToken() {
    return new Promise<string>((res, rej) => {
      jwt.sign(
        { admin: true },
        this.secret,
        { expiresIn: "1d" },
        (err, token) => {
          if (err || !token) {
            rej(new InternalServerError("Falha ao gerar token.", err));
          } else {
            res(token);
          }
        }
      );
    });
  }

  public static hasValidCatalogAdminToken(authorization: string | undefined): boolean {
    const match = typeof authorization === "string" ? /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization) : null;
    if (!match?.[1]) return false;
    try {
      const payload = jwt.verify(match[1], this.secret, { algorithms: ["HS256"] });
      return typeof payload === "object" && payload["admin"] === true;
    } catch { return false; }
  }

  public static async validateTokenMiddleware(
    req: Request,
    res: Response,
    next: NextFunction
  ) {
    if (!AuthService.hasValidCatalogAdminToken(req.headers.authorization)) {
      res.status(401).json({ message: "Faça o login administrativo para acessar este recurso." });
      return;
    }
    next();
  }

  public static async login({
    login,
    password,
  }: LoginDto): Promise<{ token: string }> {
    const findUser = await prisma.user.findFirst({
      where: { login },
    });

    if (!findUser) {
      throw new UnauthorizedError("Login e/ou senha incorreto(s).");
    }

    const passwordMatch = findUser.password === password;

    if (!passwordMatch) {
      throw new UnauthorizedError("Login e/ou senha incorreto(s).");
    }

    const token = await this.generateToken();

    return { token };
  }
}

export default AuthService;
