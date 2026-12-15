from pydantic import BaseModel, ConfigDict, Field


class ChangePasswordIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    current_password: str = Field(strict=True, min_length=1, max_length=256, repr=False)
    new_password: str = Field(strict=True, min_length=12, max_length=128, repr=False)


class AdminPasswordResetIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    new_password: str = Field(strict=True, min_length=12, max_length=128, repr=False)
