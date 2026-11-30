{ pkgs }:
{
  role = "reviewer";
  description = "Checks the patch for regression test coverage.";
  runtime = {
    nodejs = pkgs.nodejs_24;
    piSdkVersion = "1.7.0";
  };
}
