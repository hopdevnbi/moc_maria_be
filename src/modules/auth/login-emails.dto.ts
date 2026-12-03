import { IsEmail, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class StartLoginEmailDto {
  @IsEmail() @MaxLength(320) email!: string;
  @IsString() @MinLength(1) @MaxLength(128) currentPassword!: string;
}
export class ConfirmLoginEmailDto {
  @IsString() @Matches(/^\d{6}$/) code!: string;
}
