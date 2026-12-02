import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class GoogleLoginDto {
  @IsString()
  @MinLength(20)
  @MaxLength(8192)
  credential!: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  password?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  referralCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  referralDeviceId?: string;
}
