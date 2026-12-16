import { Equals, IsDateString, IsInt, Matches, Min } from 'class-validator';

export class CreateTournamentPreferenceDto {
  @Equals('TOURNAMENT') purpose: string;
  @Matches(/^tournament-[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i) reference: string;
  @IsInt() @Min(1) amount: number;
  @IsDateString() expiresAt: string;
}

export class ReconcileTournamentDto {
  @Matches(/^tournament-[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i) reference: string;
}
